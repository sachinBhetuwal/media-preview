#!/usr/bin/env python3
"""
Frameless translucent GTK4 Lightbox / Video Modal for mcp-media-preview-app.
Reads newline-delimited JSON commands from stdin so subsequent opens take <5ms,
and exits cleanly as soon as stdin closes.
"""

import json
import math
import sys
import gi

gi.require_version("Gtk", "4.0")
gi.require_version("Gdk", "4.0")
gi.require_version("GdkPixbuf", "2.0")
from gi.repository import Gtk, Gdk, GdkPixbuf, GLib


CSS = b"""
window.mp-overlay-win {
  background-color: rgba(10, 10, 14, 0.82);
}

button.mp-circle-btn {
  min-width: 40px;
  min-height: 40px;
  padding: 0;
  border-radius: 999px;
  background-color: rgba(28, 28, 34, 0.80);
  background-image: none;
  color: #f3f4f6;
  border: 1px solid rgba(255, 255, 255, 0.16);
  box-shadow: 0 4px 14px rgba(0, 0, 0, 0.35);
}

button.mp-circle-btn:hover {
  background-color: rgba(54, 54, 66, 0.94);
  border-color: rgba(255, 255, 255, 0.32);
}

label.mp-counter-pill {
  background-color: rgba(16, 16, 20, 0.72);
  color: rgba(255, 255, 255, 0.80);
  padding: 4px 12px;
  border-radius: 999px;
  border: 1px solid rgba(255, 255, 255, 0.12);
  font-size: 12px;
}

.mp-video-frame {
  border-radius: 10px;
  background-color: #000000;
}

box.mp-player-bar {
  background-image: linear-gradient(to top, rgba(0, 0, 0, 0.84), rgba(0, 0, 0, 0.38) 65%, rgba(0, 0, 0, 0));
  padding: 18px 10px 8px 10px;
}

button.mp-player-btn {
  min-width: 32px;
  min-height: 32px;
  padding: 0;
  border-radius: 6px;
  background-color: transparent;
  background-image: none;
  border: none;
  box-shadow: none;
}

button.mp-player-btn:hover {
  background-color: rgba(255, 255, 255, 0.15);
}

label.mp-player-time {
  color: rgba(255, 255, 255, 0.90);
  font-size: 12px;
  font-feature-settings: "tnum" 1;
}
"""

PLAY_SVG = b"""<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="#ffffff"><path d="M8 5.5v13l11-6.5-11-6.5z"/></svg>"""
PAUSE_SVG = b"""<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="#ffffff"><path d="M6 5h4v14H6V5zm8 0h4v14h-4V5z"/></svg>"""
# YouTube-style two inward corners of a rectangle (exit fullscreen / minimize inside player)
YT_MIN_SVG = b"""<svg xmlns="http://www.w3.org/2000/svg" width="18" height="18" viewBox="0 0 24 24" fill="none" stroke="#ffffff" stroke-width="2.2" stroke-linecap="round" stroke-linejoin="round"><path d="M4 10h4a1 1 0 0 0 1-1V5M20 14h-4a1 1 0 0 0-1 1v4"/></svg>"""


def make_svg_image(svg_bytes: bytes, size: int = 18) -> Gtk.Image:
    tex = Gdk.Texture.new_from_bytes(GLib.Bytes.new(svg_bytes))
    img = Gtk.Image.new_from_paintable(tex)
    img.set_pixel_size(size)
    return img


def format_us(us: int) -> str:
    if us <= 0:
        return "0:00"
    sec = int(round(us / 1_000_000.0))
    return f"{sec // 60}:{sec % 60:02d}"


class MediaModalController:
    def __init__(self, app: Gtk.Application):
        self.app = app
        self.win = None
        self.overlay = None
        self.stage_bin = None
        self.close_btn = None
        self.prev_btn = None
        self.next_btn = None
        self.counter_lbl = None

        self.mode = None  # "image" | "video"
        self.paths = []
        self.index = 0
        self.media_file = None
        self.active_widget = None
        self.aspect_frame = None
        self.video_controls = None
        self.play_btn = None
        self.time_lbl = None
        self.scrub_area = None
        self.scrub_hover = False
        self.scrub_dragging = False
        self.tick_source_id = 0
        self.hide_bar_source_id = 0
        self.pending_seek_us = 0
        self.current_request_id = None

        self.img_pixbuf = None
        self.img_zoom = 1.0
        self.img_pan_x = 0.0
        self.img_pan_y = 0.0
        self.img_pointer_x = None
        self.img_pointer_y = None
        self.img_drag_start_pan = (0.0, 0.0)
        self.img_was_dragged = False
        self.img_pinch_base_zoom = 1.0

        self.play_tex = None
        self.pause_tex = None

    def ensure_window(self):
        if self.win is not None:
            return

        provider = Gtk.CssProvider()
        provider.load_from_data(CSS)
        Gtk.StyleContext.add_provider_for_display(
            Gdk.Display.get_default(),
            provider,
            Gtk.STYLE_PROVIDER_PRIORITY_APPLICATION,
        )

        self.play_tex = Gdk.Texture.new_from_bytes(GLib.Bytes.new(PLAY_SVG))
        self.pause_tex = Gdk.Texture.new_from_bytes(GLib.Bytes.new(PAUSE_SVG))

        win = Gtk.ApplicationWindow(application=self.app)
        win.set_title("Media Preview")
        win.set_decorated(False)
        win.add_css_class("mp-overlay-win")
        win.set_default_size(1280, 820)

        overlay = Gtk.Overlay()
        win.set_child(overlay)

        stage_bin = Gtk.Box(orientation=Gtk.Orientation.VERTICAL)
        stage_bin.set_hexpand(True)
        stage_bin.set_vexpand(True)
        stage_bin.set_margin_top(48)
        stage_bin.set_margin_bottom(48)
        stage_bin.set_margin_start(88)
        stage_bin.set_margin_end(88)
        overlay.set_child(stage_bin)

        click = Gtk.GestureClick()
        click.set_button(1)
        click.connect("released", self.on_overlay_click)
        overlay.add_controller(click)

        # Single top-right Close (×) button on the modal backdrop
        close_btn = Gtk.Button.new_from_icon_name("window-close-symbolic")
        close_btn.add_css_class("mp-circle-btn")
        close_btn.set_tooltip_text("Close (Esc)")
        close_btn.set_halign(Gtk.Align.END)
        close_btn.set_valign(Gtk.Align.START)
        close_btn.set_margin_top(20)
        close_btn.set_margin_end(24)
        close_btn.connect("clicked", lambda *_: self.hide_modal())
        overlay.add_overlay(close_btn)

        # Left & Right symbolic chevron buttons (multi-image only)
        prev_btn = Gtk.Button.new_from_icon_name("go-previous-symbolic")
        prev_btn.add_css_class("mp-circle-btn")
        prev_btn.set_halign(Gtk.Align.START)
        prev_btn.set_valign(Gtk.Align.CENTER)
        prev_btn.set_margin_start(24)
        prev_btn.connect("clicked", lambda *_: self.step_image(-1))
        overlay.add_overlay(prev_btn)

        next_btn = Gtk.Button.new_from_icon_name("go-next-symbolic")
        next_btn.add_css_class("mp-circle-btn")
        next_btn.set_halign(Gtk.Align.END)
        next_btn.set_valign(Gtk.Align.CENTER)
        next_btn.set_margin_end(24)
        next_btn.connect("clicked", lambda *_: self.step_image(1))
        overlay.add_overlay(next_btn)

        counter_lbl = Gtk.Label(label="")
        counter_lbl.add_css_class("mp-counter-pill")
        counter_lbl.set_halign(Gtk.Align.CENTER)
        counter_lbl.set_valign(Gtk.Align.END)
        counter_lbl.set_margin_bottom(16)
        overlay.add_overlay(counter_lbl)

        key_ctrl = Gtk.EventControllerKey()
        key_ctrl.set_propagation_phase(Gtk.PropagationPhase.CAPTURE)
        key_ctrl.connect("key-pressed", self.on_key_pressed)
        win.add_controller(key_ctrl)

        win.connect("close-request", self.on_close_request)

        self.win = win
        self.overlay = overlay
        self.stage_bin = stage_bin
        self.close_btn = close_btn
        self.prev_btn = prev_btn
        self.next_btn = next_btn
        self.counter_lbl = counter_lbl

    def on_close_request(self, *_):
        self.hide_modal()
        return True

    def clear_stage(self):
        if self.tick_source_id:
            GLib.source_remove(self.tick_source_id)
            self.tick_source_id = 0
        if self.hide_bar_source_id:
            GLib.source_remove(self.hide_bar_source_id)
            self.hide_bar_source_id = 0

        if self.media_file is not None:
            try:
                self.media_file.set_playing(False)
                self.media_file.clear()
            except Exception:
                pass
            self.media_file = None

        if self.stage_bin is not None:
            child = self.stage_bin.get_first_child()
            while child is not None:
                nxt = child.get_next_sibling()
                self.stage_bin.remove(child)
                child = nxt

        self.active_widget = None
        self.aspect_frame = None
        self.video_controls = None
        self.play_btn = None
        self.time_lbl = None
        self.scrub_area = None
        self.scrub_hover = False
        self.scrub_dragging = False
        self.img_pixbuf = None
        self.img_zoom = 1.0
        self.img_pan_x = 0.0
        self.img_pan_y = 0.0
        self.img_pointer_x = None
        self.img_pointer_y = None
        self.img_was_dragged = False

    def emit_closed_event(self):
        if self.current_request_id:
            payload = {"event": "closed", "id": self.current_request_id, "mode": self.mode}
            if self.mode == "video" and self.media_file is not None:
                cur_sec = max(0.0, self.media_file.get_timestamp() / 1_000_000.0)
                payload["currentTime"] = round(cur_sec, 3)
                payload["wasPlaying"] = bool(self.media_file.get_playing())
            try:
                sys.stdout.write(json.dumps(payload) + "\n")
                sys.stdout.flush()
            except Exception:
                pass
            self.current_request_id = None

    def hide_modal(self):
        self.emit_closed_event()
        self.clear_stage()
        self.mode = None
        if self.win is not None:
            self.win.set_visible(False)

    def _image_draw_box(self, bw: float, bh: float):
        if self.img_pixbuf is None or bw <= 0 or bh <= 0:
            return None
        iw = self.img_pixbuf.get_width()
        ih = self.img_pixbuf.get_height()
        if iw <= 0 or ih <= 0:
            return None
        base_scale = min(bw / iw, bh / ih)
        s = base_scale * self.img_zoom
        dw, dh = iw * s, ih * s
        max_px = max(0.0, (dw - bw) / 2.0)
        max_py = max(0.0, (dh - bh) / 2.0)
        self.img_pan_x = max(-max_px, min(max_px, self.img_pan_x))
        self.img_pan_y = max(-max_py, min(max_py, self.img_pan_y))
        x0 = (bw - dw) / 2.0 + self.img_pan_x
        y0 = (bh - dh) / 2.0 + self.img_pan_y
        return (x0, y0, dw, dh, s)

    def get_drawn_media_rect(self):
        if self.active_widget is None or self.overlay is None:
            return None

        ok, bounds = self.active_widget.compute_bounds(self.overlay)
        if not ok:
            return None

        bx, by = bounds.get_x(), bounds.get_y()
        bw, bh = bounds.get_width(), bounds.get_height()
        if bw <= 0 or bh <= 0:
            return None

        if self.mode == "image" and self.img_pixbuf is not None:
            box = self._image_draw_box(bw, bh)
            if box is not None:
                x0, y0, dw, dh, _ = box
                cx0 = max(0.0, x0)
                cy0 = max(0.0, y0)
                cx1 = min(bw, x0 + dw)
                cy1 = min(bh, y0 + dh)
                return (bx + cx0, by + cy0, max(0.0, cx1 - cx0), max(0.0, cy1 - cy0))

        return (bx, by, bw, bh)

    def _hit_widget(self, w, x, y):
        if w is None or not w.get_visible() or w.get_opacity() <= 0.05:
            return False
        ok, b = w.compute_bounds(self.overlay)
        if not ok:
            return False
        return b.get_x() <= x <= b.get_x() + b.get_width() and b.get_y() <= y <= b.get_y() + b.get_height()

    def on_overlay_click(self, _gesture, n_press, x, y):
        if self.mode is None:
            return
        if self.img_was_dragged:
            self.img_was_dragged = False
            return
        for w in (self.close_btn, self.prev_btn, self.next_btn, self.video_controls):
            if self._hit_widget(w, x, y):
                return

        rect = self.get_drawn_media_rect()
        if rect is None:
            self.hide_modal()
            return

        rx, ry, rw, rh = rect
        inside = (rx <= x <= rx + rw) and (ry <= y <= ry + rh)

        if not inside and n_press == 1:
            self.hide_modal()
            return

        if inside:
            if self.mode == "video" and self.media_file is not None:
                if n_press == 1:
                    self.toggle_video_play()
                elif n_press == 2:
                    self.hide_modal()
            elif self.mode == "image" and n_press == 2:
                if self.img_zoom > 1.05:
                    self.reset_image_zoom()
                else:
                    self.hide_modal()

    def on_key_pressed(self, _ctrl, keyval, _keycode, _state):
        if self.mode is None:
            return False
        if keyval in (Gdk.KEY_Escape, Gdk.KEY_f, Gdk.KEY_F):
            self.hide_modal()
            return True
        if self.mode == "image":
            if keyval in (Gdk.KEY_plus, Gdk.KEY_equal, Gdk.KEY_KP_Add):
                self.zoom_image_by(1.25)
                return True
            if keyval in (Gdk.KEY_minus, Gdk.KEY_KP_Subtract):
                self.zoom_image_by(0.8)
                return True
            if keyval in (Gdk.KEY_0, Gdk.KEY_KP_0):
                self.reset_image_zoom()
                return True
            if len(self.paths) > 1:
                if keyval == Gdk.KEY_Left:
                    self.step_image(-1)
                    return True
                if keyval == Gdk.KEY_Right:
                    self.step_image(1)
                    return True
        if self.mode == "video" and self.media_file is not None:
            if keyval == Gdk.KEY_space:
                self.toggle_video_play()
                return True
            if keyval == Gdk.KEY_Left:
                cur = self.media_file.get_timestamp()
                self.media_file.seek(max(0, cur - 5_000_000))
                self.reveal_video_bar()
                return True
            if keyval == Gdk.KEY_Right:
                dur = self.media_file.get_duration()
                cur = self.media_file.get_timestamp()
                if dur > 0:
                    self.media_file.seek(min(dur, cur + 5_000_000))
                    self.reveal_video_bar()
                return True
        return False

    def reset_image_zoom(self):
        self.img_zoom = 1.0
        self.img_pan_x = 0.0
        self.img_pan_y = 0.0
        if self.active_widget is not None:
            self.active_widget.set_cursor(None)
            self.active_widget.queue_draw()

    def zoom_image_by(self, factor: float, anchor_x: float = None, anchor_y: float = None):
        if self.mode != "image" or self.active_widget is None:
            return
        bw = float(self.active_widget.get_width())
        bh = float(self.active_widget.get_height())
        if bw <= 0 or bh <= 0:
            return
        old_zoom = self.img_zoom
        new_zoom = max(1.0, min(8.0, old_zoom * factor))
        if abs(new_zoom - old_zoom) < 1e-4:
            return
        if new_zoom <= 1.02:
            self.reset_image_zoom()
            return
        ax = anchor_x if anchor_x is not None else (self.img_pointer_x if self.img_pointer_x is not None else bw / 2.0)
        ay = anchor_y if anchor_y is not None else (self.img_pointer_y if self.img_pointer_y is not None else bh / 2.0)
        dx = ax - bw / 2.0
        dy = ay - bh / 2.0
        ratio = new_zoom / old_zoom
        self.img_pan_x = dx - (dx - self.img_pan_x) * ratio
        self.img_pan_y = dy - (dy - self.img_pan_y) * ratio
        self.img_zoom = new_zoom
        self.active_widget.set_cursor_from_name("grab")
        self.active_widget.queue_draw()

    def draw_image_area(self, _area, cr, width, height):
        box = self._image_draw_box(float(width), float(height))
        if box is None:
            return
        x0, y0, _dw, _dh, scale = box
        cr.save()
        cr.translate(x0, y0)
        cr.scale(scale, scale)
        Gdk.cairo_set_source_pixbuf(cr, self.img_pixbuf, 0, 0)
        cr.paint()
        cr.restore()

    def _on_img_motion(self, _ctrl, x, y):
        self.img_pointer_x = x
        self.img_pointer_y = y

    def _on_img_scroll(self, _ctrl, _dx, dy):
        if self.mode != "image" or dy == 0:
            return False
        factor = math.pow(1.18, -dy)
        self.zoom_image_by(factor, self.img_pointer_x, self.img_pointer_y)
        return True

    def _on_img_pinch_begin(self, _gesture, _seq):
        self.img_pinch_base_zoom = self.img_zoom

    def _on_img_pinch_changed(self, _gesture, scale):
        if self.mode != "image" or self.img_pinch_base_zoom <= 0:
            return
        target = self.img_pinch_base_zoom * scale
        self.zoom_image_by(target / max(0.01, self.img_zoom))

    def _on_img_drag_begin(self, _gesture, _x, _y):
        self.img_drag_start_pan = (self.img_pan_x, self.img_pan_y)
        self.img_was_dragged = False
        if self.img_zoom > 1.02 and self.active_widget is not None:
            self.active_widget.set_cursor_from_name("grabbing")

    def _on_img_drag_update(self, _gesture, offset_x, offset_y):
        if self.img_zoom <= 1.02 or self.active_widget is None:
            return
        if abs(offset_x) > 4 or abs(offset_y) > 4:
            self.img_was_dragged = True
        self.img_pan_x = self.img_drag_start_pan[0] + offset_x
        self.img_pan_y = self.img_drag_start_pan[1] + offset_y
        self.active_widget.queue_draw()

    def _on_img_drag_end(self, _gesture, _offset_x, _offset_y):
        if self.active_widget is not None:
            self.active_widget.set_cursor_from_name("grab" if self.img_zoom > 1.02 else None)

    def render_current_image(self):
        self.clear_stage()
        if not self.paths:
            self.hide_modal()
            return

        path = self.paths[self.index]
        try:
            self.img_pixbuf = GdkPixbuf.Pixbuf.new_from_file(path)
        except Exception:
            self.img_pixbuf = None

        area = Gtk.DrawingArea()
        area.set_hexpand(True)
        area.set_vexpand(True)
        area.set_draw_func(self.draw_image_area)

        motion = Gtk.EventControllerMotion()
        motion.connect("motion", self._on_img_motion)
        area.add_controller(motion)

        scroll = Gtk.EventControllerScroll.new(Gtk.EventControllerScrollFlags.VERTICAL)
        scroll.connect("scroll", self._on_img_scroll)
        area.add_controller(scroll)

        pinch = Gtk.GestureZoom()
        pinch.connect("begin", self._on_img_pinch_begin)
        pinch.connect("scale-changed", self._on_img_pinch_changed)
        area.add_controller(pinch)

        drag = Gtk.GestureDrag()
        drag.set_button(1)
        drag.connect("drag-begin", self._on_img_drag_begin)
        drag.connect("drag-update", self._on_img_drag_update)
        drag.connect("drag-end", self._on_img_drag_end)
        area.add_controller(drag)

        self.stage_bin.append(area)
        self.active_widget = area

        multi = len(self.paths) > 1
        self.prev_btn.set_visible(multi)
        self.next_btn.set_visible(multi)
        self.counter_lbl.set_visible(multi)
        if multi:
            self.counter_lbl.set_text(f"{self.index + 1} / {len(self.paths)}")

    def step_image(self, delta: int):
        if self.mode != "image" or len(self.paths) <= 1:
            return
        self.index = (self.index + delta) % len(self.paths)
        self.render_current_image()

    # ---------------- Custom YouTube-style In-Player Video Controls ----------------

    def toggle_video_play(self):
        if self.media_file is None:
            return
        self.media_file.set_playing(not self.media_file.get_playing())
        self.reveal_video_bar()
        self.sync_video_ui()

    def reveal_video_bar(self):
        if self.video_controls is not None:
            self.video_controls.set_opacity(1.0)
        if self.hide_bar_source_id:
            GLib.source_remove(self.hide_bar_source_id)
            self.hide_bar_source_id = 0
        if self.media_file is not None and self.media_file.get_playing() and not self.scrub_dragging:
            self.hide_bar_source_id = GLib.timeout_add(2200, self._auto_hide_bar)

    def _auto_hide_bar(self):
        self.hide_bar_source_id = 0
        if (
            self.video_controls is not None
            and self.media_file is not None
            and self.media_file.get_playing()
            and not self.scrub_dragging
            and not self.scrub_hover
        ):
            self.video_controls.set_opacity(0.0)
        return False

    def sync_aspect_ratio(self, mf, *_):
        if self.aspect_frame is None:
            return
        iw = mf.get_intrinsic_width()
        ih = mf.get_intrinsic_height()
        if iw > 0 and ih > 0:
            self.aspect_frame.set_ratio(iw / float(ih))

    def on_media_prepared(self, mf, _pspec):
        self.sync_aspect_ratio(mf)
        if mf.get_prepared() and self.pending_seek_us > 0:
            mf.seek(self.pending_seek_us)
            self.pending_seek_us = 0
        self.sync_video_ui()

    def draw_scrub_bar(self, _area, cr, width, height):
        if width <= 4 or height <= 0:
            return
        bar_h = 5.0 if (self.scrub_hover or self.scrub_dragging) else 3.0
        y0 = (height - bar_h) / 2.0
        r = bar_h / 2.0

        # Track background
        cr.set_source_rgba(1.0, 1.0, 1.0, 0.28)
        self._rounded_rect(cr, 0, y0, width, bar_h, r)
        cr.fill()

        # Progress fill
        ratio = 0.0
        if self.media_file is not None:
            dur = self.media_file.get_duration()
            cur = self.media_file.get_timestamp()
            if dur > 0:
                ratio = max(0.0, min(1.0, cur / float(dur)))

        fill_w = width * ratio
        if fill_w > 0.5:
            cr.set_source_rgba(1.0, 1.0, 1.0, 0.96)
            self._rounded_rect(cr, 0, y0, max(bar_h, fill_w), bar_h, r)
            cr.fill()

    @staticmethod
    def _rounded_rect(cr, x, y, w, h, r):
        r = min(r, w / 2.0, h / 2.0)
        cr.new_sub_path()
        cr.arc(x + w - r, y + r, r, -math.pi / 2, 0)
        cr.arc(x + w - r, y + h - r, r, 0, math.pi / 2)
        cr.arc(x + r, y + h - r, r, math.pi / 2, math.pi)
        cr.arc(x + r, y + r, r, math.pi, 3 * math.pi / 2)
        cr.close_path()

    def seek_from_x(self, x: float):
        if self.media_file is None or self.scrub_area is None:
            return
        dur = self.media_file.get_duration()
        w = max(1.0, float(self.scrub_area.get_width()))
        if dur > 0:
            ratio = max(0.0, min(1.0, x / w))
            self.media_file.seek(int(ratio * dur))
            self.sync_video_ui()

    def sync_video_ui(self):
        if self.media_file is None:
            return False
        playing = self.media_file.get_playing()
        if self.play_btn is not None:
            child = self.play_btn.get_child()
            if isinstance(child, Gtk.Image):
                child.set_from_paintable(self.pause_tex if playing else self.play_tex)
        if self.time_lbl is not None:
            cur = self.media_file.get_timestamp()
            dur = self.media_file.get_duration()
            self.time_lbl.set_text(
                f"{format_us(cur)} / {format_us(dur)}" if dur > 0 else format_us(cur)
            )
        if self.scrub_area is not None:
            self.scrub_area.queue_draw()
        if not playing and self.video_controls is not None:
            self.video_controls.set_opacity(1.0)
        return True

    def build_video_stage(self, path: str, start_sec: float, loop: bool):
        self.clear_stage()
        self.prev_btn.set_visible(False)
        self.next_btn.set_visible(False)
        self.counter_lbl.set_visible(False)

        mf = Gtk.MediaFile.new_for_filename(path)
        self.pending_seek_us = int(start_sec * 1_000_000) if start_sec > 0.05 else 0
        mf.connect("notify::prepared", self.on_media_prepared)
        mf.connect("notify::intrinsic-width", self.sync_aspect_ratio)
        mf.connect("notify::intrinsic-height", self.sync_aspect_ratio)
        mf.connect("notify::playing", lambda *_: self.sync_video_ui())
        if loop:
            mf.set_loop(True)

        af = Gtk.AspectFrame(xalign=0.5, yalign=0.5, ratio=9.0 / 16.0, obey_child=False)
        af.set_hexpand(True)
        af.set_vexpand(True)

        player_overlay = Gtk.Overlay()
        player_overlay.add_css_class("mp-video-frame")
        player_overlay.set_overflow(Gtk.Overflow.HIDDEN)

        pic = Gtk.Picture.new_for_paintable(mf)
        pic.set_can_shrink(True)
        pic.set_content_fit(Gtk.ContentFit.CONTAIN)
        pic.set_hexpand(True)
        pic.set_vexpand(True)
        player_overlay.set_child(pic)

        # Bottom YouTube-style player bar inside the video rectangle
        vbar = Gtk.Box(orientation=Gtk.Orientation.VERTICAL, spacing=2)
        vbar.add_css_class("mp-player-bar")
        vbar.set_valign(Gtk.Align.END)
        vbar.set_hexpand(True)

        scrub = Gtk.DrawingArea()
        scrub.set_content_height(14)
        scrub.set_hexpand(True)
        scrub.set_draw_func(self.draw_scrub_bar)

        scrub_motion = Gtk.EventControllerMotion()
        scrub_motion.connect("enter", lambda *_: self._set_scrub_hover(True))
        scrub_motion.connect("leave", lambda *_: self._set_scrub_hover(False))
        scrub.add_controller(scrub_motion)

        drag = Gtk.GestureDrag()
        drag.set_button(1)
        drag.connect("drag-begin", self._on_scrub_begin)
        drag.connect("drag-update", self._on_scrub_update)
        drag.connect("drag-end", self._on_scrub_end)
        scrub.add_controller(drag)

        row = Gtk.Box(orientation=Gtk.Orientation.HORIZONTAL, spacing=6)
        row.set_hexpand(True)

        play_btn = Gtk.Button()
        play_btn.add_css_class("mp-player-btn")
        play_btn.set_tooltip_text("Play / Pause (Space)")
        play_img = Gtk.Image.new_from_paintable(self.pause_tex)
        play_img.set_pixel_size(18)
        play_btn.set_child(play_img)
        play_btn.connect("clicked", lambda *_: self.toggle_video_play())

        time_lbl = Gtk.Label(label="0:00")
        time_lbl.add_css_class("mp-player-time")
        time_lbl.set_hexpand(True)
        time_lbl.set_xalign(0.0)

        min_btn = Gtk.Button()
        min_btn.add_css_class("mp-player-btn")
        min_btn.set_tooltip_text("Exit full screen (Esc)")
        min_btn.set_child(make_svg_image(YT_MIN_SVG, 18))
        min_btn.connect("clicked", lambda *_: self.hide_modal())

        row.append(play_btn)
        row.append(time_lbl)
        row.append(min_btn)

        vbar.append(scrub)
        vbar.append(row)
        player_overlay.add_overlay(vbar)

        motion = Gtk.EventControllerMotion()
        motion.connect("enter", lambda *_: self.reveal_video_bar())
        motion.connect("motion", lambda *_: self.reveal_video_bar())
        player_overlay.add_controller(motion)

        af.set_child(player_overlay)
        self.stage_bin.append(af)

        self.media_file = mf
        self.aspect_frame = af
        self.active_widget = player_overlay
        self.video_controls = vbar
        self.play_btn = play_btn
        self.time_lbl = time_lbl
        self.scrub_area = scrub

        mf.set_playing(True)
        self.reveal_video_bar()
        self.tick_source_id = GLib.timeout_add(80, self.sync_video_ui)

    def _set_scrub_hover(self, state: bool):
        self.scrub_hover = state
        if self.scrub_area is not None:
            self.scrub_area.queue_draw()
        if state:
            self.reveal_video_bar()

    def _on_scrub_begin(self, _gesture, start_x, _start_y):
        self.scrub_dragging = True
        self._scrub_origin_x = start_x
        self.seek_from_x(start_x)
        self.reveal_video_bar()

    def _on_scrub_update(self, _gesture, offset_x, _offset_y):
        if self.scrub_dragging:
            self.seek_from_x(getattr(self, "_scrub_origin_x", 0.0) + offset_x)

    def _on_scrub_end(self, _gesture, offset_x, _offset_y):
        if self.scrub_dragging:
            self.seek_from_x(getattr(self, "_scrub_origin_x", 0.0) + offset_x)
            self.scrub_dragging = False
            self.reveal_video_bar()

    def open_payload(self, payload: dict):
        self.ensure_window()
        self.emit_closed_event()
        mode = payload.get("mode", "image")
        paths = [p for p in payload.get("paths", []) if isinstance(p, str) and p]
        if not paths:
            return

        self.current_request_id = payload.get("requestId")
        self.mode = mode
        self.paths = paths
        self.index = max(0, min(len(paths) - 1, int(payload.get("startIndex", 0) or 0)))

        if mode == "video":
            start_sec = float(payload.get("startTime", 0) or 0)
            self.build_video_stage(paths[self.index], start_sec, bool(payload.get("loop")))
        else:
            self.render_current_image()

        self.win.maximize()
        self.win.set_visible(True)
        self.win.present()


def main():
    if not Gtk.init_check() or Gdk.Display.get_default() is None:
        sys.stderr.write("[modal] GTK4 display initialization failed\n")
        sys.exit(1)

    app = Gtk.Application(application_id=None)
    app.connect("activate", lambda *_: None)
    app.register(None)
    app.hold()

    ctrl = MediaModalController(app)

    sys.stdout.write(json.dumps({"event": "ready"}) + "\n")
    sys.stdout.flush()

    def on_stdin_line(channel, cond):
        if cond & (GLib.IO_HUP | GLib.IO_ERR):
            app.quit()
            return False
        status, line, _, _ = channel.read_line()
        if status == GLib.IOStatus.EOF:
            app.quit()
            return False
        if line:
            try:
                payload = json.loads(line.strip())
                ctrl.open_payload(payload)
            except Exception as exc:
                sys.stderr.write(f"[modal] invalid payload: {exc}\n")
        return True

    ch = GLib.IOChannel.unix_new(sys.stdin.fileno())
    ch.set_encoding("utf-8")
    ch.set_buffered(True)
    GLib.io_add_watch(ch, GLib.IO_IN | GLib.IO_HUP | GLib.IO_ERR, on_stdin_line)

    app.run([])


if __name__ == "__main__":
    main()
