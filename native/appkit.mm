#import <AppKit/AppKit.h>
#include <pthread.h>
#include <dispatch/dispatch.h>
#include <string.h>
#include <cmath>
#import <objc/runtime.h>

// When a window first becomes key, AppKit recomputes titlebar materials; swapping
// internal view classes triggers a wild pointer crash (macOS 26 SIGSEGV @ 0x100000000).
// Only adjust standard button and container frames without taking over view classes.

@interface DSHWindowButtonInset : NSObject
@property(nonatomic, weak) NSWindow* window;
@property(nonatomic) NSPoint inset;
@property(nonatomic, strong) NSArray* observers;
@property(nonatomic) BOOL scheduled;
- (void)apply;
- (void)scheduleApply;
@end

static char buttonInsetKey;

@implementation DSHWindowButtonInset
- (void)apply {
  NSWindow* window = self.window;
  if (!window || (window.styleMask & NSWindowStyleMaskFullScreen)) return;
  NSButton* close = [window standardWindowButton:NSWindowCloseButton];
  NSButton* mini = [window standardWindowButton:NSWindowMiniaturizeButton];
  NSButton* zoom = [window standardWindowButton:NSWindowZoomButton];
  NSView* container = close.superview.superview;
  if (!close || !mini || !zoom || !container) return;
  // The inset is the top-left corner of the first button, matching Electron's
  // `trafficLightPosition`; the titlebar container only has to be tall enough to
  // keep that corner visible, never taller than the buttons plus the inset.
  // Button frames live in the container's coordinate space (origin bottom-left),
  // so the inset is applied against the container height, not the window height.
  NSRect button = close.frame;
  NSRect frame = container.frame;
  frame.size.height = MAX(frame.size.height, self.inset.y + button.size.height);
  frame.origin.y = window.frame.size.height - frame.size.height;
  if (!NSEqualRects(container.frame, frame)) container.frame = frame;
  CGFloat spacing = mini.frame.origin.x - close.frame.origin.x;
  CGFloat top = frame.size.height;
  NSButton* buttons[] = { close, mini, zoom };
  for (int i = 0; i < 3; ++i) {
    NSPoint origin = buttons[i].frame.origin;
    origin.x = self.inset.x + i * spacing;
    origin.y = top - self.inset.y - buttons[i].frame.size.height;
    if (!NSEqualPoints(buttons[i].frame.origin, origin)) [buttons[i] setFrameOrigin:origin];
  }
}

- (void)scheduleApply {
  if (self.scheduled) return;
  self.scheduled = YES;
  __weak DSHWindowButtonInset* inset = self;
  dispatch_async(dispatch_get_main_queue(), ^{
    DSHWindowButtonInset* pending = inset;
    if (!pending) return;
    pending.scheduled = NO;
    [pending apply];
  });
}

- (void)dealloc {
  NSNotificationCenter* center = [NSNotificationCenter defaultCenter];
  for (id observer in self.observers) [center removeObserver:observer];
}
@end

// Stable Node-API ABI; no Electron/V8 headers or renderer access is required.
extern "C" {
typedef void* napi_env;
typedef void* napi_value;
typedef void* napi_callback_info;
typedef napi_value (*napi_callback)(napi_env, napi_callback_info);
typedef int napi_status;
napi_status napi_get_cb_info(napi_env, napi_callback_info, size_t*, napi_value*, napi_value*, void**);
napi_status napi_is_buffer(napi_env, napi_value, bool*);
napi_status napi_get_buffer_info(napi_env, napi_value, void**, size_t*);
napi_status napi_get_value_bool(napi_env, napi_value, bool*);
napi_status napi_get_boolean(napi_env, bool, napi_value*);
napi_status napi_get_undefined(napi_env, napi_value*);
napi_status napi_get_value_double(napi_env, napi_value, double*);
napi_status napi_get_value_string_utf8(napi_env, napi_value, char*, size_t, size_t*);
napi_status napi_create_function(napi_env, const char*, size_t, napi_callback, void*, napi_value*);
napi_status napi_set_named_property(napi_env, napi_value, const char*, napi_value);
napi_status napi_throw_error(napi_env, const char*, const char*);
}

namespace {
napi_value fail(napi_env env, const char* message) {
  napi_throw_error(env, nullptr, message ? message : "AppKit error");
  return nullptr;
}
napi_value fail_exception(napi_env env, NSException* exception) {
  return fail(env, exception.reason.UTF8String);
}
napi_value done(napi_env env) {
  napi_value result = nullptr;
  napi_get_undefined(env, &result);
  return result;
}
bool args_for(napi_env env, napi_callback_info info, size_t expected, napi_value* args) {
  size_t count = expected;
  return napi_get_cb_info(env, info, &count, args, nullptr, nullptr) == 0 && count == expected;
}
NSWindow* window_for_view(napi_env env, napi_value value) {
  if (!pthread_main_np()) {
    fail(env, "AppKit window access must run on the main thread");
    return nil;
  }
  bool buffer = false;
  void* data = nullptr;
  size_t length = 0;
  if (napi_is_buffer(env, value, &buffer) != 0 || !buffer
      || napi_get_buffer_info(env, value, &data, &length) != 0 || length != sizeof(void*) || !data) {
    fail(env, "native window handle must be a pointer-sized Buffer");
    return nil;
  }
  void* view = nullptr;
  memcpy(&view, data, sizeof(view));
  // Compare addresses against owned objects; never dereference a supplied pointer.
  for (NSWindow* window in NSApp.windows) {
    if (view && (__bridge void*)window.contentView == view) return window;
  }
  fail(env, "native view does not belong to an AppKit window in this process");
  return nil;
}

napi_value configure_style(napi_env env, napi_callback_info info) {
  napi_value args[4];
  bool decorated = false, hidden = false;
  char style[16] = {};
  size_t length = 0;
  if (!args_for(env, info, 4, args)
      || napi_get_value_bool(env, args[1], &decorated) != 0
      || napi_get_value_string_utf8(env, args[2], style, sizeof(style), &length) != 0
      || length >= sizeof(style)
      || napi_get_value_bool(env, args[3], &hidden) != 0) {
    return fail(env, "invalid AppKit style arguments");
  }
  const bool is_visible = strcmp(style, "visible") == 0;
  const bool is_transparent = strcmp(style, "transparent") == 0;
  const bool is_overlay = strcmp(style, "overlay") == 0;
  if (!is_visible && !is_transparent && !is_overlay) {
    return fail(env, "invalid AppKit style arguments");
  }
  NSWindow* window = window_for_view(env, args[0]);
  if (!window) return nullptr;
  @try {
    static const NSWindowButton button_types[3] = {
      NSWindowCloseButton, NSWindowMiniaturizeButton, NSWindowZoomButton
    };
    bool present[3], enabled[3];
    for (int i = 0; i < 3; ++i) {
      NSButton* button = [window standardWindowButton:button_types[i]];
      present[i] = button != nil;
      enabled[i] = button.enabled;
    }
    NSRect frame = window.frame;
    NSWindowStyleMask mask = window.styleMask;
    if (decorated) mask |= NSWindowStyleMaskTitled;
    else mask &= ~NSWindowStyleMaskTitled;
    // Only Overlay extends content behind the title bar; Visible keeps the native caption inset.
    if (is_overlay) mask |= NSWindowStyleMaskFullSizeContentView;
    else mask &= ~NSWindowStyleMaskFullSizeContentView;
    window.styleMask = mask;
    window.titlebarAppearsTransparent = !is_visible;
    window.titleVisibility = hidden ? NSWindowTitleHidden : NSWindowTitleVisible;
    [window setFrame:frame display:YES];
    for (int i = 0; i < 3; ++i) {
      NSButton* button = [window standardWindowButton:button_types[i]];
      if (present[i] && button) {
        button.enabled = enabled[i];
        button.hidden = !decorated;
      }
    }
    [window.contentView layoutSubtreeIfNeeded];
    return done(env);
  } @catch (NSException* exception) { return fail_exception(env, exception); }
}

napi_value set_maximizable(napi_env env, napi_callback_info info) {
  napi_value args[2];
  bool maximizable = false;
  if (!args_for(env, info, 2, args) || napi_get_value_bool(env, args[1], &maximizable) != 0) {
    return fail(env, "setMaximizable expects a native window handle and boolean");
  }
  NSWindow* window = window_for_view(env, args[0]);
  if (!window) return nullptr;
  @try {
    NSButton* zoom = [window standardWindowButton:NSWindowZoomButton];
    if (!zoom) {
      if (!(window.styleMask & NSWindowStyleMaskTitled)) return done(env);
      return fail(env, "native zoom button is unavailable");
    }
    zoom.enabled = maximizable && (window.styleMask & NSWindowStyleMaskResizable) != 0;
    return done(env);
  } @catch (NSException* exception) { return fail_exception(env, exception); }
}

napi_value is_maximizable(napi_env env, napi_callback_info info) {
  napi_value args[1], result = nullptr;
  if (!args_for(env, info, 1, args)) return fail(env, "isMaximizable expects a native window handle");
  NSWindow* window = window_for_view(env, args[0]);
  if (!window) return nullptr;
  @try {
    NSButton* zoom = [window standardWindowButton:NSWindowZoomButton];
    if (!zoom) {
      if (!(window.styleMask & NSWindowStyleMaskTitled)) return napi_get_boolean(env, false, &result) == 0 ? result : fail(env, "cannot read native zoom button state");
      return fail(env, "native zoom button is unavailable");
    }
    if (napi_get_boolean(env, zoom.enabled, &result) != 0) return fail(env, "cannot read native zoom button state");
    return result;
  } @catch (NSException* exception) { return fail_exception(env, exception); }
}

napi_value set_traffic_light_position(napi_env env, napi_callback_info info) {
  napi_value args[3];
  double x = 0, y = 0;
  if (!args_for(env, info, 3, args)
      || napi_get_value_double(env, args[1], &x) != 0
      || napi_get_value_double(env, args[2], &y) != 0
      || !std::isfinite(x) || !std::isfinite(y)) {
    return fail(env, "setTrafficLightPosition expects a native handle and finite logical coordinates");
  }
  NSWindow* window = window_for_view(env, args[0]);
  if (!window) return nullptr;
  @try {
    NSButton* close = [window standardWindowButton:NSWindowCloseButton];
    if (!close || !close.superview.superview) return fail(env, "native titlebar controls are unavailable");
    DSHWindowButtonInset* layout = objc_getAssociatedObject(window, &buttonInsetKey);
    if (!layout) {
      layout = [DSHWindowButtonInset new];
      layout.window = window;
      objc_setAssociatedObject(window, &buttonInsetKey, layout, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
      NSNotificationCenter* center = [NSNotificationCenter defaultCenter];
      __weak DSHWindowButtonInset* inset = layout;
      layout.observers = @[
        [center addObserverForName:NSWindowDidResizeNotification object:window queue:nil usingBlock:^(NSNotification* note) { [inset scheduleApply]; }],
        [center addObserverForName:NSWindowDidBecomeKeyNotification object:window queue:nil usingBlock:^(NSNotification* note) { [inset scheduleApply]; }],
        [center addObserverForName:NSWindowDidResignKeyNotification object:window queue:nil usingBlock:^(NSNotification* note) { [inset scheduleApply]; }],
        [center addObserverForName:NSWindowDidExitFullScreenNotification object:window queue:nil usingBlock:^(NSNotification* note) { [inset scheduleApply]; }],
      ];
    }
    layout.inset = NSMakePoint(x, y);
    [layout apply];
    return done(env);
  } @catch (NSException* exception) { return fail_exception(env, exception); }
}

// AppKit drags a window only from the live press event, and the renderer
// reaches this adapter one IPC hop after the click, so remember that press
// and clear it on mouse-up to avoid retaining closed windows.
static NSEvent* lastLeftMouseDown;

static void remember_left_mouse_down() {
  static dispatch_once_t once;
  dispatch_once(&once, ^{
    [NSEvent addLocalMonitorForEventsMatchingMask:(NSEventMaskLeftMouseDown | NSEventMaskLeftMouseUp)
                                          handler:^NSEvent*(NSEvent* event) {
      lastLeftMouseDown = event.type == NSEventTypeLeftMouseDown ? event : nil;
      return event;
    }];
  });
}

napi_value start_drag(napi_env env, napi_callback_info info) {
  napi_value args[1];
  if (!args_for(env, info, 1, args)) return fail(env, "startDrag expects a native window handle");
  NSWindow* window = window_for_view(env, args[0]);
  if (!window) return nullptr;
  NSEvent* event = lastLeftMouseDown;
  if (!event || event.window != window || (NSEvent.pressedMouseButtons & 1) == 0) {
    return fail(env, "startDrag needs the left mouse button held on the window");
  }
  @try {
    [window performWindowDragWithEvent:event];
    return done(env);
  } @catch (NSException* exception) { return fail_exception(env, exception); }
}

static NSVisualEffectView* find_visual_effect_view(NSView* view) {
  if ([view isKindOfClass:[NSVisualEffectView class]]) return (NSVisualEffectView*)view;
  for (NSView* child in view.subviews) {
    NSVisualEffectView* found = find_visual_effect_view(child);
    if (found) return found;
  }
  return nil;
}

// The sidebar material is inserted here instead of relying on
// `BrowserWindow.setVibrancy`: the runtime-created window keeps an opaque
// background layer that hides Electron's own vibrant view. Owning the view keeps
// the official combination (clear window + clear webContents + sidebar material)
// intact for windows created by the Tauri runtime.
static NSString* const kDshVibrancyIdentifier = @"dsh-vibrancy";

// Applying the material also rewrites the window background and its opaque flag.
// The view is invisible to Electron, so only this side can undo those writes; keep
// the original appearance (`backgroundColor`, `isOpaque`) to restore it verbatim.
static char vibrancyAppearanceKey;

static void remember_window_appearance(NSWindow* window) {
  if (objc_getAssociatedObject(window, &vibrancyAppearanceKey)) return;
  objc_setAssociatedObject(window, &vibrancyAppearanceKey,
                           @[window.backgroundColor ?: [NSNull null], @(window.isOpaque)],
                           OBJC_ASSOCIATION_RETAIN_NONATOMIC);
}

static void restore_window_appearance(NSWindow* window) {
  NSArray* saved = objc_getAssociatedObject(window, &vibrancyAppearanceKey);
  if (!saved) return;
  objc_setAssociatedObject(window, &vibrancyAppearanceKey, nil, OBJC_ASSOCIATION_RETAIN_NONATOMIC);
  if (saved[0] != [NSNull null]) window.backgroundColor = (NSColor*)saved[0];
  [window setOpaque:[saved[1] boolValue]];
}

static void remove_vibrancy_views(NSWindow* window) {
  for (NSView* child in [window.contentView.subviews copy]) {
    if ([child.identifier isEqualToString:kDshVibrancyIdentifier]) [child removeFromSuperview];
  }
}

static bool vibrancy_material(const char* name, NSVisualEffectMaterial* material) {
  if (strcmp(name, "titlebar") == 0) *material = NSVisualEffectMaterialTitlebar;
  else if (strcmp(name, "selection") == 0) *material = NSVisualEffectMaterialSelection;
  else if (strcmp(name, "menu") == 0) *material = NSVisualEffectMaterialMenu;
  else if (strcmp(name, "popover") == 0) *material = NSVisualEffectMaterialPopover;
  else if (strcmp(name, "sidebar") == 0) *material = NSVisualEffectMaterialSidebar;
  else if (strcmp(name, "header") == 0) *material = NSVisualEffectMaterialHeaderView;
  else if (strcmp(name, "sheet") == 0) *material = NSVisualEffectMaterialSheet;
  else if (strcmp(name, "window") == 0) *material = NSVisualEffectMaterialWindowBackground;
  else if (strcmp(name, "hud") == 0) *material = NSVisualEffectMaterialHUDWindow;
  else if (strcmp(name, "fullscreen-ui") == 0) *material = NSVisualEffectMaterialFullScreenUI;
  else if (strcmp(name, "tooltip") == 0) *material = NSVisualEffectMaterialToolTip;
  else if (strcmp(name, "content") == 0) *material = NSVisualEffectMaterialContentBackground;
  else if (strcmp(name, "under-window") == 0) *material = NSVisualEffectMaterialUnderWindowBackground;
  else if (strcmp(name, "under-page") == 0) *material = NSVisualEffectMaterialUnderPageBackground;
  else return false;
  return true;
}

napi_value apply_vibrancy(napi_env env, napi_callback_info info) {
  napi_value args[3];
  char materialName[32] = {}, stateName[16] = {};
  size_t materialLength = 0, stateLength = 0;
  if (!args_for(env, info, 3, args)
      || napi_get_value_string_utf8(env, args[1], materialName, sizeof(materialName), &materialLength) != 0
      || materialLength >= sizeof(materialName)
      || napi_get_value_string_utf8(env, args[2], stateName, sizeof(stateName), &stateLength) != 0
      || stateLength >= sizeof(stateName)) {
    return fail(env, "applyVibrancy expects a native window handle, material and state");
  }
  NSVisualEffectMaterial material;
  if (!vibrancy_material(materialName, &material)) return fail(env, "invalid vibrancy material");
  NSVisualEffectState state = NSVisualEffectStateFollowsWindowActiveState;
  if (strcmp(stateName, "active") == 0) state = NSVisualEffectStateActive;
  else if (strcmp(stateName, "inactive") == 0) state = NSVisualEffectStateInactive;
  NSWindow* window = window_for_view(env, args[0]);
  if (!window) return nullptr;
  @try {
    NSView* content = window.contentView;
    if (!content) return fail(env, "window has no content view");
    remember_window_appearance(window);
    remove_vibrancy_views(window);
    NSVisualEffectView* view = [[NSVisualEffectView alloc] initWithFrame:content.bounds];
    view.identifier = kDshVibrancyIdentifier;
    view.autoresizingMask = NSViewWidthSizable | NSViewHeightSizable;
    view.blendingMode = NSVisualEffectBlendingModeBehindWindow;
    view.material = material;
    view.state = state;
    [content addSubview:view positioned:NSWindowBelow relativeTo:nil];
    // Opaque window + clear background: every unpainted pixel shows the material
    // instead of the desktop, which is what keeps the rounded window shape solid.
    window.backgroundColor = [NSColor clearColor];
    [window setOpaque:NO];
    return done(env);
  } @catch (NSException* exception) { return fail_exception(env, exception); }
}

napi_value clear_vibrancy(napi_env env, napi_callback_info info) {
  napi_value args[1];
  if (!args_for(env, info, 1, args)) return fail(env, "clearVibrancy expects a native window handle");
  NSWindow* window = window_for_view(env, args[0]);
  if (!window) return nullptr;
  @try {
    remove_vibrancy_views(window);
    restore_window_appearance(window);
    return done(env);
  } @catch (NSException* exception) { return fail_exception(env, exception); }
}

napi_value set_visual_effect_state(napi_env env, napi_callback_info info) {
  napi_value args[2];
  char state[16] = {};
  size_t length = 0;
  if (!args_for(env, info, 2, args)
      || napi_get_value_string_utf8(env, args[1], state, sizeof(state), &length) != 0
      || length >= sizeof(state)) {
    return fail(env, "setVisualEffectState expects a native window handle and state");
  }
  NSVisualEffectState effect;
  if (strcmp(state, "followWindow") == 0) effect = NSVisualEffectStateFollowsWindowActiveState;
  else if (strcmp(state, "active") == 0) effect = NSVisualEffectStateActive;
  else if (strcmp(state, "inactive") == 0) effect = NSVisualEffectStateInactive;
  else return fail(env, "invalid visual effect state");
  NSWindow* window = window_for_view(env, args[0]);
  if (!window) return nullptr;
  @try {
    // Electron builds the vibrant view lazily inside the content view; its
    // visualEffectState is otherwise constructor-only, so reach the view AppKit
    // already owns instead of recreating the window.
    NSVisualEffectView* vibrancy = find_visual_effect_view(window.contentView);
    if (!vibrancy) return fail(env, "the window has no vibrancy view to update");
    vibrancy.state = effect;
    return done(env);
  } @catch (NSException* exception) { return fail_exception(env, exception); }
}

napi_value is_decorated(napi_env env, napi_callback_info info) {
  napi_value args[1], result = nullptr;
  if (!args_for(env, info, 1, args)) return fail(env, "isDecorated expects a native window handle");
  NSWindow* window = window_for_view(env, args[0]);
  if (!window) return nullptr;
  // Electron keeps NSWindowStyleMaskTitled on frameless windows for shadow and
  // corner rounding and hides the caption controls instead, so the mask alone
  // over-reports a decorated frame. Report what is actually on screen.
  NSButton* close = [window standardWindowButton:NSWindowCloseButton];
  bool decorated = (window.styleMask & NSWindowStyleMaskTitled) != 0
    && close && ![close isHiddenOrHasHiddenAncestor];
  if (napi_get_boolean(env, decorated, &result) != 0) {
    return fail(env, "cannot read AppKit decorations");
  }
  return result;
}

} // namespace

extern "C" __attribute__((visibility("default"))) napi_value napi_register_module_v1(napi_env env, napi_value exports) {
  remember_left_mouse_down();
  const struct { const char* name; napi_callback fn; } bindings[] = {
    { "configureStyle", configure_style },
    { "isDecorated", is_decorated },
    { "setMaximizable", set_maximizable },
    { "isMaximizable", is_maximizable },
    { "setTrafficLightPosition", set_traffic_light_position },
    { "setVisualEffectState", set_visual_effect_state },
    { "applyVibrancy", apply_vibrancy },
    { "clearVibrancy", clear_vibrancy },
    { "startDrag", start_drag },
  };
  for (const auto& binding : bindings) {
    napi_value function = nullptr;
    if (napi_create_function(env, binding.name, static_cast<size_t>(-1), binding.fn, nullptr, &function) != 0
        || napi_set_named_property(env, exports, binding.name, function) != 0) return nullptr;
  }
  return exports;
}
