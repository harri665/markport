'use strict';

/**
 * Markport - Glass.
 *
 * The browser version of Obsidian's "Translucent window". On a Mac, Obsidian
 * turns it on with electronWindow.setVibrancy() and the body class
 * `is-translucent`, and macOS blurs the desktop behind the window. A web page
 * can't see behind its own window, so here the "desktop" is a wallpaper the
 * user picks from the vault:
 *
 *   - The image is blurred and saturated once, at a quarter of the screen's
 *     size, and shown on a fixed layer behind the app. Moving pixels through
 *     backdrop-filter over the whole window would cost a lot every frame, and
 *     would blur the app's own content too.
 *   - The layer is the size of the screen and is shifted by the window's
 *     position on it, so when the browser window moves, the wallpaper stays
 *     still, like a real desktop. No event fires when a window moves, so the
 *     position is polled: every frame while it changes, four times a second
 *     while it doesn't.
 *   - `is-translucent` turns on Obsidian's own translucency CSS (the same
 *     rules the desktop app uses), and any theme's `.is-translucent` rules.
 *   - Menus, popups and the command palette get a real backdrop-filter, since
 *     they float over page content the browser can see.
 *   - Like macOS, the glass turns more solid while the window is in the
 *     background, and goes away in full screen.
 *
 * Where it can't follow the window: Linux on Wayland (browsers report the
 * window at 0,0) and Firefox with fingerprinting protection. The wallpaper
 * still shows there, it just doesn't stay put when the window moves.
 *
 * Off Markport (the native Obsidian app, which gets Markport's plugins
 * through settings sync) the plugin does nothing: the app has real glass.
 */

const obsidian = require('obsidian');

const IMAGE_EXTS = new Set(['png', 'jpg', 'jpeg', 'webp', 'gif', 'avif', 'bmp']);
const DEFAULTS = {
  enabled: true,
  wallpaper: '',      // vault path of the image behind the glass
  blur: 48,           // px
  tint: null,         // how much of the theme's base color covers the glass; null = the theme's own
  follow: true,       // keep the wallpaper still when the window moves
  popups: true,       // frosted menus, popups and the command palette
  dimInactive: true,  // more solid while the window is in the background
};
const SCALE = 4;           // blur a quarter-size copy, then scale it back up
const SATURATE = 1.7;      // vibrancy makes colors behind the glass richer
const QUIET_FRAMES = 60;   // frames without movement before slowing down
const SLOW_POLL_MS = 250;

function isImage(file) {
  return file instanceof obsidian.TFile && IMAGE_EXTS.has(file.extension.toLowerCase());
}

function makeCanvas(w, h) {
  const el = document.createElement('canvas');
  el.width = w;
  el.height = h;
  const ctx = el.getContext('2d');
  ctx.imageSmoothingQuality = 'high';
  return { el, ctx };
}

class GlassPlugin extends obsidian.Plugin {
  async onload() {
    if (typeof window.__owPlatform === 'undefined') {
      console.log('[markport-glass] not running on Markport, skipping');
      return;
    }
    this.active = true;
    this.settings = Object.assign({}, DEFAULTS, await this.loadData());
    this.url = null;          // object URL of the blurred wallpaper
    this.rendered = null;     // { w, h } of the screen it was made for
    this.loadToken = 0;
    this.lastKey = '';
    this.quietFrames = 0;
    this.raf = 0;
    this.timeout = 0;

    this.layer = document.body.createDiv({ cls: 'mp-glass-wallpaper' });
    document.body.prepend(this.layer);

    this.addSettingTab(new GlassSettingTab(this.app, this));

    this.registerEvent(this.app.workspace.on('file-menu', (menu, file) => {
      if (!isImage(file)) return;
      menu.addItem((item) => item
        .setTitle('Use as glass wallpaper')
        .setIcon('app-window')
        .setSection('action')
        .onClick(() => this.update({ wallpaper: file.path, enabled: true })));
    }));
    this.addCommand({
      id: 'toggle',
      name: 'Toggle glass',
      callback: () => this.update({ enabled: !this.settings.enabled }),
    });

    // Keep the wallpaper setting pointing at the right file.
    this.registerEvent(this.app.vault.on('modify', (file) => {
      if (file.path === this.settings.wallpaper) this.loadWallpaper();
    }));
    this.registerEvent(this.app.vault.on('rename', (file, oldPath) => {
      if (oldPath === this.settings.wallpaper) this.update({ wallpaper: file.path });
    }));
    this.registerEvent(this.app.vault.on('delete', (file) => {
      if (file.path === this.settings.wallpaper) this.loadWallpaper();
    }));

    // Inactive window: document.hasFocus() is still true when an iframe in
    // the page has focus, so only a real switch away dims the glass.
    const focus = () => window.setTimeout(() => this.applyFocus(), 0);
    this.registerDomEvent(window, 'blur', focus);
    this.registerDomEvent(window, 'focus', focus);

    this.registerDomEvent(document, 'fullscreenchange', () => this.apply());
    const fullscreenQuery = window.matchMedia('(display-mode: fullscreen)');
    const onFullscreen = () => this.apply();
    fullscreenQuery.addEventListener('change', onFullscreen);
    this.register(() => fullscreenQuery.removeEventListener('change', onFullscreen));
    this.fullscreenQuery = fullscreenQuery;

    this.registerDomEvent(window, 'resize', () => { this.quietFrames = 0; this.place(false); });

    this.apply();
    this.applyFocus();
    this.app.workspace.onLayoutReady(() => this.loadWallpaper());
    this.schedule();
  }

  onunload() {
    if (!this.active) return;
    this.active = false;
    cancelAnimationFrame(this.raf);
    window.clearTimeout(this.timeout);
    clearTimeout(this.reloadTimer);
    if (this.url) URL.revokeObjectURL(this.url);
    this.layer.remove();
    const body = document.body;
    body.removeClass('mp-glass', 'is-translucent', 'mp-glass-popups', 'mp-glass-inactive', 'mp-glass-tinted');
    body.style.removeProperty('--mp-glass-tint');
  }

  async update(patch) {
    Object.assign(this.settings, patch);
    await this.saveData(this.settings);
    if ('wallpaper' in patch || 'blur' in patch || 'enabled' in patch) await this.loadWallpaper();
    else this.apply();
    this.applyFocus();
  }

  isFullscreen() {
    return !!document.fullscreenElement || this.fullscreenQuery.matches;
  }

  // Classes and variables for the current settings and state.
  apply() {
    if (!this.active) return;
    const s = this.settings;
    const body = document.body;
    const glass = s.enabled && !!this.url && !this.isFullscreen();
    body.toggleClass('mp-glass', glass);
    body.toggleClass('is-translucent', glass);
    body.toggleClass('mp-glass-popups', s.enabled && s.popups);
    // Left to the theme until the user picks a tint: some themes (Isinglass)
    // style their own translucent look, as they do on the desktop.
    const tinted = typeof s.tint === 'number';
    body.toggleClass('mp-glass-tinted', tinted);
    if (tinted) body.style.setProperty('--mp-glass-tint', String(s.tint));
    else body.style.removeProperty('--mp-glass-tint');
    this.layer.toggleClass('is-shown', glass);
    this.layer.toggleClass('is-css-blur', !!this.cssBlur);
    this.layer.style.setProperty('--mp-glass-blur', s.blur + 'px');
    if (glass) this.place(true);
  }

  applyFocus() {
    if (!this.active) return;
    document.body.toggleClass('mp-glass-inactive', this.settings.dimInactive && !document.hasFocus());
  }

  // ── The wallpaper ──────────────────────────────────────────────────────

  async loadWallpaper() {
    if (!this.active) return;
    const token = ++this.loadToken;
    const s = this.settings;
    const file = s.wallpaper ? this.app.vault.getAbstractFileByPath(s.wallpaper) : null;
    let url = null;
    if (s.enabled && isImage(file)) {
      try {
        url = await this.render(file);
      } catch (err) {
        console.warn('[markport-glass] could not use ' + file.path + ' as the wallpaper', err);
      }
    }
    if (token !== this.loadToken || !this.active) {
      if (url) URL.revokeObjectURL(url);
      return;
    }
    if (this.url) URL.revokeObjectURL(this.url);
    this.url = url;
    this.layer.style.backgroundImage = url ? 'url("' + url + '")' : '';
    this.apply();
  }

  // A blurred copy of the image, covering the screen, as an object URL.
  async render(file) {
    const bitmap = await createImageBitmap(new Blob([await this.app.vault.readBinary(file)]));
    const W = screen.width;
    const H = screen.height;
    const w = Math.max(1, Math.round(W / SCALE));
    const h = Math.max(1, Math.round(H / SCALE));
    const radius = this.settings.blur / SCALE;
    // Draw the image past each edge, so the blur has real pixels to mix in
    // there instead of fading into transparent black.
    const margin = Math.ceil(radius * 3);
    const src = makeCanvas(w + 2 * margin, h + 2 * margin);
    const k = Math.max(src.el.width / bitmap.width, src.el.height / bitmap.height);
    const dw = bitmap.width * k;
    const dh = bitmap.height * k;
    src.ctx.drawImage(bitmap, (src.el.width - dw) / 2, (src.el.height - dh) / 2, dw, dh);
    bitmap.close();

    const out = makeCanvas(w, h);
    // Older Safari has no canvas filters: blur the layer with CSS instead.
    this.cssBlur = !('filter' in out.ctx);
    if (!this.cssBlur) out.ctx.filter = 'blur(' + radius + 'px) saturate(' + SATURATE + ')';
    out.ctx.drawImage(src.el, -margin, -margin);
    this.rendered = { w: W, h: H };

    const blob = await new Promise((resolve) => out.el.toBlob(resolve, 'image/png'));
    if (!blob) throw new Error('the browser could not encode the blurred image');
    return URL.createObjectURL(blob);
  }

  // ── Keeping it still while the window moves ────────────────────────────

  schedule() {
    if (!this.active) return;
    if (this.quietFrames < QUIET_FRAMES) this.raf = requestAnimationFrame(() => this.poll());
    else this.timeout = window.setTimeout(() => this.poll(), SLOW_POLL_MS);
  }

  poll() {
    this.raf = 0;
    this.timeout = 0;
    if (this.place(false)) this.quietFrames = 0;
    else this.quietFrames++;
    this.schedule();
  }

  // Line the screen-sized layer up with the screen. Returns true when it moved.
  place(force) {
    if (!this.active || !this.layer.hasClass('is-shown')) return false;
    const W = screen.width;
    const H = screen.height;
    let x;
    let y;
    if (this.settings.follow) {
      // The page starts inside the browser's frame: side borders split evenly,
      // and what's left of the height difference is the toolbar on top.
      const side = Math.max(0, (window.outerWidth - window.innerWidth) / 2);
      const top = Math.max(0, window.outerHeight - window.innerHeight - side);
      x = window.screenX - (screen.left || 0) + side;
      y = window.screenY - (screen.top || 0) + top;
    } else {
      x = (W - window.innerWidth) / 2;
      y = (H - window.innerHeight) / 2;
    }
    const key = x + ',' + y + ',' + W + 'x' + H;
    if (!force && key === this.lastKey) return false;
    this.lastKey = key;

    // Moved to a screen of another size: make the blurred copy again.
    if (this.rendered && (this.rendered.w !== W || this.rendered.h !== H)) {
      clearTimeout(this.reloadTimer);
      this.reloadTimer = setTimeout(() => this.loadWallpaper(), 300);
    }
    const st = this.layer.style;
    st.width = W + 'px';
    st.height = H + 'px';
    st.transform = 'translate(' + -x + 'px, ' + -y + 'px)';
    return true;
  }
}

class ImagePicker extends obsidian.FuzzySuggestModal {
  constructor(app, onPick) {
    super(app);
    this.onPick = onPick;
    this.setPlaceholder('Choose an image for the glass wallpaper');
  }

  getItems() {
    return this.app.vault.getFiles().filter(isImage);
  }

  getItemText(file) {
    return file.path;
  }

  onChooseItem(file) {
    this.onPick(file);
  }
}

class GlassSettingTab extends obsidian.PluginSettingTab {
  constructor(app, plugin) {
    super(app, plugin);
    this.plugin = plugin;
  }

  display() {
    const { containerEl, plugin } = this;
    const s = plugin.settings;
    containerEl.empty();

    new obsidian.Setting(containerEl)
      .setName('Glass')
      .setDesc("Make the window see-through, like Obsidian's translucent window on the desktop. "
        + "A browser can't show what's behind its window, so the glass shows a wallpaper you choose.")
      .addToggle((t) => t.setValue(s.enabled).onChange((v) => plugin.update({ enabled: v })));

    const wallpaper = new obsidian.Setting(containerEl)
      .setName('Wallpaper')
      .setDesc(s.wallpaper
        ? s.wallpaper
        : 'No image chosen. Until you choose one, only menus and popups are frosted. '
          + 'You can also right-click an image and choose "Use as glass wallpaper".')
      .addButton((b) => b
        .setButtonText(s.wallpaper ? 'Change' : 'Choose image')
        .onClick(() => new ImagePicker(this.app, async (file) => {
          await plugin.update({ wallpaper: file.path, enabled: true });
          this.display();
        }).open()));
    if (s.wallpaper) {
      wallpaper.addExtraButton((b) => b
        .setIcon('x')
        .setTooltip('Remove the wallpaper')
        .onClick(async () => {
          await plugin.update({ wallpaper: '' });
          this.display();
        }));
    }

    new obsidian.Setting(containerEl)
      .setName('Blur')
      .setDesc('How soft the wallpaper looks behind the glass.')
      .addSlider((sl) => sl
        .setLimits(0, 120, 4)
        .setValue(s.blur)
        .setDynamicTooltip()
        .onChange((v) => plugin.update({ blur: v })));

    const tint = new obsidian.Setting(containerEl)
      .setName('Tint')
      .setDesc(typeof s.tint === 'number'
        ? "How much of the theme's color covers the wallpaper. Lower is clearer."
        : "How much of the theme's color covers the wallpaper. Lower is clearer. Now: the theme's own.")
      .addSlider((sl) => sl
        .setLimits(0, 1, 0.05)
        .setValue(typeof s.tint === 'number' ? s.tint : 0.6)
        .setDynamicTooltip()
        .onChange(async (v) => {
          const first = typeof s.tint !== 'number';
          await plugin.update({ tint: v });
          if (first) this.display();
        }));
    if (typeof s.tint === 'number') {
      tint.addExtraButton((b) => b
        .setIcon('rotate-ccw')
        .setTooltip("Use the theme's tint")
        .onClick(async () => {
          await plugin.update({ tint: null });
          this.display();
        }));
    }

    new obsidian.Setting(containerEl)
      .setName('Keep the wallpaper still when the window moves')
      .setDesc("Like a real desktop. It can't on Linux with Wayland, where browsers don't know where the window is.")
      .addToggle((t) => t.setValue(s.follow).onChange((v) => plugin.update({ follow: v })));

    new obsidian.Setting(containerEl)
      .setName('Frosted menus and popups')
      .setDesc('Blur what is behind menus, popups, dialogs and the command palette.')
      .addToggle((t) => t.setValue(s.popups).onChange((v) => plugin.update({ popups: v })));

    new obsidian.Setting(containerEl)
      .setName('More solid in the background')
      .setDesc('Tint the glass more while you are using another window, as macOS does.')
      .addToggle((t) => t.setValue(s.dimInactive).onChange((v) => plugin.update({ dimInactive: v })));
  }
}

module.exports = GlassPlugin;
