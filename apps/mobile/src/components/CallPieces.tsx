import { useEffect, useState, type ReactNode } from 'react';
import { Animated, Easing, Pressable, Text, View, type StyleProp, type ViewStyle } from 'react-native';
import { RTCView, type MediaStream as NativeMediaStream } from 'react-native-webrtc';
import { colors, styles } from '../styles';
import { t } from '../i18n';
import { ActionLink, Avatar, Icon, type IconName } from './ui';

/** The same background as the phone's own incoming call screen (LastCallCallActivity). */
export const callBackground = { backgroundColor: '#142E42', experimental_backgroundImage: 'linear-gradient(135deg, #174E54, #142E42 50%, #26204A)' } as ViewStyle;

/** The caller's circle; the rings breathe while the call is ringing. */
export function CallAvatar({ name, id, size, ringing }: { name: string; id: string; size: number; ringing: boolean }) {
  const [pulse] = useState(() => new Animated.Value(0));
  useEffect(() => {
    if (!ringing) return;
    const loop = Animated.loop(Animated.sequence([1, 0].map(toValue => Animated.timing(pulse, { toValue, duration: 1100, easing: Easing.inOut(Easing.quad), useNativeDriver: true }))));
    loop.start();
    return () => { loop.stop(); pulse.setValue(0); };
  }, [ringing, pulse]);
  return <View style={{ width: size * 1.5, height: ringing ? size * 1.5 : size, alignItems: 'center', justifyContent: 'center' }}>
    {ringing && [1.5, 1.25].map(to => <Animated.View key={to} style={{ position: 'absolute', width: size, height: size, borderRadius: size / 2, backgroundColor: 'rgba(255,255,255,0.12)', transform: [{ scale: pulse.interpolate({ inputRange: [0, 1], outputRange: [1, to] }) }] }} />)}
    <Avatar name={name} id={id} size={size} />
  </View>;
}

/** A round button with its name underneath, as on a phone. */
export function CallButton({ icon, label, title, onPress, color, hangUp, size = 66, disabled, checked }: { icon: IconName; /** Read aloud. */ label: string; title: string; onPress: () => void; color?: string; hangUp?: boolean; size?: number; disabled?: boolean; checked?: boolean }) {
  return <Pressable accessibilityRole={checked === undefined ? 'button' : 'switch'} accessibilityLabel={label} accessibilityState={{ disabled, ...(checked === undefined ? {} : { checked }) }} disabled={disabled} style={({ pressed }) => [styles.callControl, pressed && styles.pressed, disabled && styles.disabled]} onPress={onPress}>
    <View style={[styles.callCircle, { width: size, height: size, borderRadius: size / 2 }, checked && { backgroundColor: colors.accent }, !!color && { backgroundColor: color }]}>
      <View style={hangUp && { transform: [{ rotate: '135deg' }] }}><Icon name={icon} color={colors.white} size={size * 0.43} /></View>
    </View>
    <Text numberOfLines={1} style={styles.callControlLabel}>{title}</Text>
  </Pressable>;
}

/** Says what the phone has not allowed yet, with the button that asks. The call goes on. */
export function CallAccessNotice({ text, settings, onPress }: { text: string; settings: boolean; onPress: () => void }) {
  return <View accessibilityRole="alert" style={{ flexDirection: 'row', alignItems: 'center', gap: 10, paddingHorizontal: 15, paddingVertical: 9, borderRadius: 16, backgroundColor: 'rgba(0,0,0,0.4)', maxWidth: 420, alignSelf: 'center' }}>
    <Icon name="mic-off-outline" size={20} color={colors.white} />
    <View style={{ flexShrink: 1 }}>
      <Text style={{ color: colors.white, fontSize: 14 }}>{text}</Text>
      <ActionLink icon={settings ? 'settings-outline' : 'checkmark-circle-outline'} title={settings ? t('Open access settings') : t('Allow')} onPress={onPress} />
    </View>
  </View>;
}

/** Longest wait for a first frame before showing the view as it is (an engine that reports no frame size). */
const FIRST_FRAME_MS = 6000;
/**
 * The other side's video. Until its first frame the caller's circle is shown instead of a black rectangle:
 * the camera of the other phone takes a moment to start after it is turned on.
 */
export function RemoteVideo({ stream, style, waiting }: { stream: MediaStream; style: StyleProp<ViewStyle>; waiting: ReactNode }) {
  const url = (stream as unknown as NativeMediaStream).toURL();
  const [shown, setShown] = useState<string>();
  useEffect(() => { const timer = setTimeout(() => setShown(url), FIRST_FRAME_MS); return () => clearTimeout(timer); }, [url]);
  return <>
    <RTCView key={url} style={style} objectFit="cover" zOrder={0} pointerEvents="none" streamURL={url} onDimensionsChange={() => setShown(url)} />
    {shown !== url && <View pointerEvents="none" style={[style, callBackground, { alignItems: 'center', justifyContent: 'center' }]}>{waiting}</View>}
  </>;
}
