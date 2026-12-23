package dev.messenger.prototype.pip;

import java.lang.ref.WeakReference;
import com.facebook.react.bridge.*;
import com.facebook.react.modules.core.DeviceEventManagerModule;
import com.facebook.react.uimanager.UIManagerHelper;
import com.facebook.react.uimanager.common.UIManagerType;

public final class LastCallPipModule extends ReactContextBaseJavaModule {
  private static WeakReference<LastCallPipModule> current = new WeakReference<>(null);
  LastCallPipModule(ReactApplicationContext context) { super(context); current = new WeakReference<>(this); }
  @Override public String getName() { return "LastCallPip"; }
  @ReactMethod public void addListener(String name) {}
  @ReactMethod public void removeListeners(Integer count) {}
  static void emit(WritableMap value) {
    LastCallPipModule module = current.get();
    if (module != null && module.getReactApplicationContext().hasActiveReactInstance()) module.getReactApplicationContext().getJSModule(DeviceEventManagerModule.RCTDeviceEventEmitter.class).emit("LastCallPipChanged", value);
  }
  /**
   * React Native stops applying screen changes while its activity is paused, and an activity in the system
   * window is paused though visible: a camera turned on or off meanwhile would not show. Only drawing goes on;
   * the app still counts as being in the background.
   */
  static void draw(boolean on) {
    LastCallPipModule module = current.get();
    if (module == null || !module.getReactApplicationContext().hasActiveReactInstance()) return;
    Object manager = UIManagerHelper.getUIManager(module.getReactApplicationContext(), UIManagerType.FABRIC);
    if (!(manager instanceof LifecycleEventListener)) return;
    if (on) ((LifecycleEventListener) manager).onHostResume(); else ((LifecycleEventListener) manager).onHostPause();
  }
  @ReactMethod public void configure(String id, boolean enabled, double width, double height, Promise promise) {
    UiThreadUtil.runOnUiThread(() -> { try { LastCallPip.configure(getReactApplicationContext(), getCurrentActivity(), id, enabled, width, height); promise.resolve(LastCallPip.snapshot(getReactApplicationContext(), false)); } catch (RuntimeException error) { promise.reject("CALL_PIP", "Android could not configure video picture-in-picture", error); } });
  }
  @ReactMethod public void clear(String id) { UiThreadUtil.runOnUiThread(() -> LastCallPip.clear(id)); }
  @ReactMethod public void getState(Promise promise) {
    UiThreadUtil.runOnUiThread(() -> promise.resolve(LastCallPip.snapshot(getReactApplicationContext(), false)));
  }
}
