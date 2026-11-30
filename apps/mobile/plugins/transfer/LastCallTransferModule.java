package dev.messenger.prototype.transfer;

import com.facebook.react.bridge.*;

public final class LastCallTransferModule extends ReactContextBaseJavaModule {
  LastCallTransferModule(ReactApplicationContext context) { super(context); }
  @Override public String getName() { return "LastCallTransfer"; }
  @ReactMethod public void start(String title, String text, String channel, Promise promise) {
    try { promise.resolve(LastCallTransfer.start(getReactApplicationContext(), title, text, channel)); } catch (RuntimeException error) { promise.resolve(false); }
  }
  @ReactMethod public void update(String text) { try { LastCallTransfer.update(getReactApplicationContext(), text); } catch (RuntimeException ignored) { } }
  @ReactMethod public void stop() { try { LastCallTransfer.stop(getReactApplicationContext()); } catch (RuntimeException ignored) { } }
}
