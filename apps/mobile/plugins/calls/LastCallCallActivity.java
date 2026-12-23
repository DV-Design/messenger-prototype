package dev.messenger.prototype.calls;

import android.animation.ObjectAnimator;
import android.animation.PropertyValuesHolder;
import android.animation.ValueAnimator;
import android.app.Activity;
import dev.messenger.prototype.R;
import android.content.Intent;
import android.content.res.ColorStateList;
import android.graphics.Color;
import android.graphics.Typeface;
import android.graphics.drawable.GradientDrawable;
import android.graphics.drawable.RippleDrawable;
import android.os.Build;
import android.os.Bundle;
import android.telecom.Connection;
import android.text.TextUtils;
import android.util.TypedValue;
import android.view.Gravity;
import android.view.View;
import android.view.WindowManager;
import android.widget.FrameLayout;
import android.widget.ImageButton;
import android.widget.ImageView;
import android.widget.LinearLayout;
import android.widget.TextView;
import io.wazo.callkeep.VoiceConnectionService;
import java.util.ArrayList;
import java.util.List;

/** Call-only lockscreen surface: no chat, navigation or history. */
public final class LastCallCallActivity extends Activity {
  private String uuid;
  private boolean answering;
  private TextView hint;
  private TextView declineLabel;
  private View answerControl;
  private final List<ObjectAnimator> rings = new ArrayList<>();

  @Override protected void onCreate(Bundle state) {
    super.onCreate(state);
    Intent intent = getIntent();
    LastCallCallUiService.Entry entry = LastCallCallUiService.validate(intent);
    if (entry == null) { finish(); return; }
    if (Build.VERSION.SDK_INT >= 27) { setShowWhenLocked(true); setTurnScreenOn(true); }
    else getWindow().addFlags(WindowManager.LayoutParams.FLAG_SHOW_WHEN_LOCKED | WindowManager.LayoutParams.FLAG_TURN_SCREEN_ON);
    LastCallCallUiService.bindScreen(this, entry.uuid);
    LastCallCallTrace.add(this, "activity-open");
    render(entry);
    performAction(intent.getAction());
  }

  @Override protected void onNewIntent(Intent intent) {
    super.onNewIntent(intent); setIntent(intent);
    LastCallCallUiService.Entry entry = LastCallCallUiService.validate(intent);
    if (entry == null) { finish(); return; }
    render(entry); performAction(intent.getAction());
  }

  /** A phone's incoming call, as in Telegram: the caller in the middle, round buttons at the bottom. */
  private void render(LastCallCallUiService.Entry entry) {
    if (!entry.uuid.equals(uuid)) answering = false;
    uuid = entry.uuid;
    stopRings();
    boolean low = getResources().getConfiguration().screenHeightDp < 480;
    LinearLayout root = new LinearLayout(this);
    root.setOrientation(LinearLayout.VERTICAL);
    root.setGravity(Gravity.CENTER_HORIZONTAL);
    root.setBackground(new GradientDrawable(GradientDrawable.Orientation.TL_BR, new int[] { Color.rgb(23, 78, 84), Color.rgb(20, 46, 66), Color.rgb(38, 32, 74) }));
    root.setSystemUiVisibility(View.SYSTEM_UI_FLAG_LAYOUT_STABLE | View.SYSTEM_UI_FLAG_LAYOUT_FULLSCREEN | View.SYSTEM_UI_FLAG_LAYOUT_HIDE_NAVIGATION);
    int side = dp(24), vertical = dp(low ? 12 : 32);
    root.setPadding(side, vertical, side, vertical);
    root.setOnApplyWindowInsetsListener((view, insets) -> {
      view.setPadding(side + insets.getSystemWindowInsetLeft(), vertical + insets.getSystemWindowInsetTop(), side + insets.getSystemWindowInsetRight(), vertical + insets.getSystemWindowInsetBottom());
      return insets;
    });

    LinearLayout caller = new LinearLayout(this);
    caller.setOrientation(LinearLayout.VERTICAL);
    caller.setGravity(Gravity.CENTER);
    caller.setClipChildren(false);
    caller.addView(avatar(entry, dp(low ? 72 : 132)));
    TextView name = text(entry.name, 30, Color.WHITE);
    name.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
    name.setMaxLines(2);
    name.setEllipsize(TextUtils.TruncateAt.END);
    name.setPadding(0, dp(low ? 4 : 12), 0, dp(6));
    caller.addView(name);
    hint = text(getString(entry.video ? R.string.lastcall_call_incoming_video_label : R.string.lastcall_call_incoming_label), 16, Color.argb(200, 255, 255, 255));
    caller.addView(hint);
    root.addView(caller, new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, 0, 1));

    LinearLayout buttons = new LinearLayout(this);
    buttons.setOrientation(LinearLayout.HORIZONTAL);
    declineLabel = text(getString(R.string.lastcall_decline), 14, Color.WHITE);
    buttons.addView(control(R.drawable.lastcall_ic_call_end, Color.rgb(229, 57, 53), declineLabel, view -> decline()), new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1));
    answerControl = control(entry.video ? R.drawable.lastcall_ic_videocam : R.drawable.lastcall_ic_call, Color.rgb(46, 178, 92), text(getString(R.string.lastcall_answer), 14, Color.WHITE), view -> answer());
    buttons.addView(answerControl, new LinearLayout.LayoutParams(0, LinearLayout.LayoutParams.WRAP_CONTENT, 1));
    LinearLayout.LayoutParams row = new LinearLayout.LayoutParams(LinearLayout.LayoutParams.MATCH_PARENT, LinearLayout.LayoutParams.WRAP_CONTENT);
    row.bottomMargin = dp(low ? 0 : 24);
    root.addView(buttons, row);

    setContentView(root);
    if (answering) showConnecting();
  }

  private TextView text(String value, int sp, int color) {
    TextView view = new TextView(this);
    view.setText(value);
    view.setTextColor(color);
    view.setTextSize(TypedValue.COMPLEX_UNIT_SP, sp);
    view.setGravity(Gravity.CENTER);
    return view;
  }

  private GradientDrawable circle(int color) {
    GradientDrawable shape = new GradientDrawable();
    shape.setShape(GradientDrawable.OVAL);
    shape.setColor(color);
    return shape;
  }

  /** The same initials circle as in the chats, with rings that breathe while the phone rings. */
  private View avatar(LastCallCallUiService.Entry entry, int size) {
    FrameLayout frame = new FrameLayout(this);
    frame.setClipChildren(false);
    int box = Math.round(size * 1.6f);
    for (int index = 0; index < 2; index++) {
      View ring = new View(this);
      ring.setBackground(circle(Color.argb(index == 0 ? 38 : 24, 255, 255, 255)));
      frame.addView(ring, new FrameLayout.LayoutParams(size, size, Gravity.CENTER));
      float to = index == 0 ? 1.25f : 1.5f;
      ObjectAnimator pulse = ObjectAnimator.ofPropertyValuesHolder(ring, PropertyValuesHolder.ofFloat(View.SCALE_X, 1f, to), PropertyValuesHolder.ofFloat(View.SCALE_Y, 1f, to));
      pulse.setDuration(1100);
      pulse.setRepeatCount(ValueAnimator.INFINITE);
      pulse.setRepeatMode(ValueAnimator.REVERSE);
      pulse.start();
      rings.add(pulse);
    }
    TextView face = text(initials(entry.name), 1, Color.WHITE);
    face.setTextSize(TypedValue.COMPLEX_UNIT_PX, size * 0.36f);
    face.setTypeface(Typeface.create("sans-serif-medium", Typeface.NORMAL));
    face.setBackground(circle(entry.color));
    frame.addView(face, new FrameLayout.LayoutParams(size, size, Gravity.CENTER));
    frame.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO_HIDE_DESCENDANTS);
    frame.setLayoutParams(new LinearLayout.LayoutParams(box, box));
    return frame;
  }

  private static String initials(String name) {
    StringBuilder value = new StringBuilder();
    int count = 0;
    for (String part : name.trim().split("\\s+")) {
      if (part.isEmpty() || count++ == 2) break;
      value.appendCodePoint(part.codePointAt(0));
    }
    return value.length() == 0 ? "?" : value.toString().toUpperCase(java.util.Locale.ROOT);
  }

  private View control(int icon, int color, TextView label, View.OnClickListener action) {
    LinearLayout column = new LinearLayout(this);
    column.setOrientation(LinearLayout.VERTICAL);
    column.setGravity(Gravity.CENTER_HORIZONTAL);
    ImageButton button = new ImageButton(this);
    button.setImageResource(icon);
    button.setScaleType(ImageView.ScaleType.CENTER_INSIDE);
    int inset = dp(19);
    button.setPadding(inset, inset, inset, inset);
    button.setBackground(new RippleDrawable(ColorStateList.valueOf(Color.argb(80, 255, 255, 255)), circle(color), null));
    button.setContentDescription(label.getText());
    button.setOnClickListener(action);
    column.addView(button, new LinearLayout.LayoutParams(dp(72), dp(72)));
    label.setPadding(0, dp(10), 0, 0);
    label.setImportantForAccessibility(View.IMPORTANT_FOR_ACCESSIBILITY_NO);
    column.addView(label);
    return column;
  }

  private void stopRings() {
    for (ObjectAnimator ring : rings) ring.cancel();
    rings.clear();
  }

  private void performAction(String action) {
    if (LastCallCallUiService.ACTION_ANSWER.equals(action)) answer();
    else if (LastCallCallUiService.ACTION_DECLINE.equals(action)) decline();
  }

  private void answer() {
    LastCallCallUiService.Entry entry = LastCallCallUiService.current();
    if (entry == null || uuid == null || !uuid.equals(entry.uuid) || entry.expiresAt <= System.currentTimeMillis()) { finish(); return; }
    if (answering) return;
    answering = true; showConnecting();
    LastCallCallUiService.silenceRinging();
    LastCallCallTrace.add(this, "answer");
    Connection connection = uuid == null ? null : VoiceConnectionService.getConnection(uuid);
    if (connection != null) {
      connection.onAnswer();
      // Active at once, not after P2P connects: Telecom then holds (or ends) a call in another
      // messenger or the phone app, and that call goes quiet as soon as the person answers here.
      connection.setConnectionCapabilities(connection.getConnectionCapabilities() | Connection.CAPABILITY_HOLD | Connection.CAPABILITY_SUPPORT_HOLD);
      connection.setActive();
      LastCallCallTrace.add(this, "telecom-active");
    }
    else LastCallCallUiService.dispatchAction(this, uuid, LastCallCallUiService.ACTION_ANSWER);
    // Keep this call-only Activity visible while Android grants while-in-use microphone/camera access.
    // Core's actual active session or matching cancel/expiry closes it, never an early answer receipt.
  }

  boolean answered() { return answering; }

  private void showConnecting() {
    if (hint != null) hint.setText(getString(R.string.lastcall_connecting));
    stopRings();
    // One red button in the middle remains, as in an ongoing call.
    if (answerControl != null) answerControl.setVisibility(View.GONE);
    if (declineLabel != null) declineLabel.setText(getString(R.string.lastcall_end));
  }

  private void decline() {
    LastCallCallTrace.add(this, "decline");
    if (uuid != null) LastCallAudioService.end(getApplicationContext(), uuid);
    Connection connection = uuid == null ? null : VoiceConnectionService.getConnection(uuid);
    if (connection != null) connection.onReject();
    else LastCallCallUiService.dispatchAction(this, uuid, LastCallCallUiService.ACTION_DECLINE);
    LastCallCallUiService.stop(getApplicationContext(), uuid);
    finish();
  }

  @Override public void onBackPressed() {
    // Keep ringing: dismissing the call-only screen must not silently answer or reject.
  }

  @Override protected void onDestroy() {
    stopRings();
    LastCallCallUiService.clearScreen(this);
    super.onDestroy();
  }

  private int dp(int value) { return Math.round(value * getResources().getDisplayMetrics().density); }
}
