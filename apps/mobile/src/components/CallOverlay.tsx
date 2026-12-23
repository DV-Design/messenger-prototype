import { useEffect, useState } from 'react';
import { AppState, BackHandler, Keyboard, Modal, Platform, Pressable, ScrollView, StyleSheet, Text, View, useWindowDimensions } from 'react-native';
import { StatusBar } from 'expo-status-bar';
import { SafeAreaView, useSafeAreaInsets } from 'react-native-safe-area-context';
import { RTCView, type MediaStream as NativeMediaStream } from 'react-native-webrtc';
import { callSafetyEmoji } from '@messenger/core';
import { client, errorText, useMessenger } from '../runtime';
import { PermissionNotice } from './PermissionNotice';
import { AccessDenied } from '../permission-notice-model';
import { answerCurrentSystemCall, unlockForApp } from '../system-calls';
import { useCallAudioRoutes } from '../call-audio';
import { useCallCaptions } from '../call-captions';
import { CallCaptions } from './CallCaptions';
import { audioRouteLabel } from '../call-audio-model';
import { useCallCamera } from '../call-camera';
import type { CallCameraTrack } from '../call-camera-model';
import { nativeCallPip, useCallPip } from '../call-pip';
import { ownsLiveCall } from '../call-pip-model';
import { VideoControlsController } from '../video-controls-model';
import { colors, styles } from '../styles';
import { t } from '../i18n';
import { useCallAccess, useCallServiceMedia } from '../call-access';
import { CallAccessNotice, CallAvatar, CallButton, RemoteVideo, callBackground } from './CallPieces';
import { Icon, IconButton } from './ui';
import { markCallActive, setCallBar, useCallBar } from '../call-bar';

export function CallOverlay() {
  const { snapshot } = useMessenger();
  const call = snapshot.activeCall;
  if (!call || call.session.callState === 'idle') return null;
  // Stable for the whole call: callState changes must not remount video/PiP ownership.
  return <CallPanel key={call.session.callId ?? call.conversationId} />;
}

function CallPanel() {
  const { snapshot, identity } = useMessenger();
  const call = snapshot.activeCall;
  const collapsed = useCallBar().collapsed;
  // A new call always opens full screen; the bar disappears with the call.
  useEffect(() => { setCallBar({ collapsed: false }); return () => setCallBar(null); }, []);
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState('');
  const [audioMenu, setAudioMenu] = useState(false);
  const [videoBusy, setVideoBusy] = useState(false);
  const [controlsVisible, setControlsVisible] = useState(true);
  const [controls] = useState(() => new VideoControlsController(setControlsVisible));
  const captions = useCallCaptions(call?.session.callState === 'active' ? call.session.callId : undefined, !!call?.session.callCaptions, !!call?.session.muted, call?.session.localStream, call?.session.remoteStream);
  const insets = useSafeAreaInsets();
  const { width, height } = useWindowDimensions();
  const callId = call?.session.callId;
  const callState = call?.session.callState;

  const local = call?.session.localStream;
  const remote = call?.session.remoteStream;
  // The other side may turn its camera off mid-call: its track then stays but no longer carries video.
  const remoteVideo = call?.session.peerVideo !== false && !!remote?.getVideoTracks().some(track => track.readyState !== 'ended');
  const localVideo = !!local?.getVideoTracks().some(track => track.readyState !== 'ended');
  // Any video, from the start or turned on later, moves the sound to the speaker. Not while an incoming call still rings.
  const audio = useCallAudioRoutes(callId, callState !== 'incoming' && (!!call?.session.callVideo || remoteVideo || localVideo));
  const microphone = !!local?.getAudioTracks().some(track => track.readyState !== 'ended');
  // Show the local camera as the main stage only while an outgoing call waits
  // for the peer. An incoming/active call without a remote video track must
  // never display the phone's own camera as if it were the peer's video.
  const outgoingPreview = callState === 'outgoing' && !remoteVideo && localVideo;
  const video = remoteVideo || outgoingPreview;
  const activeVideo = callState === 'active' && remoteVideo;
  const recovering = callState === 'active' && !!call?.session.recovering;
  // Android's picture-in-picture shows the activity's own views, never a Modal (see the end of this component).
  // Once a call has had any video it stays there, so turning a camera on or off never rebuilds the video.
  const [hosted, setHosted] = useState(false);
  if (!hosted && (call?.session.callVideo || remoteVideo || localVideo)) setHosted(true);
  const access = useCallAccess({ callId, callState, callVideo: call?.session.callVideo, microphone, camera: localVideo, onError: cause => setError(errorText(cause)) });
  useCallServiceMedia(callId, callState === 'active', microphone, localVideo);
  const localTrack = local?.getVideoTracks().find(track => track.readyState === 'live');
  const camera = useCallCamera(callId, localTrack as unknown as CallCameraTrack | undefined);
  const pip = useCallPip({
    callId,
    // Any camera counts, also only your own. Armed while minimized too: Home from the chats still shows the
    // video in the system window. Not while Android asks for access: its question also covers the app.
    enabled: callState === 'active' && (remoteVideo || localVideo) && !access.asking && !videoBusy,
    width,
    height,
    // Read the LIVE client snapshot: React state can lag behind a native close.
    onClose: () => {
      const liveCallId = client().getSnapshot().activeCall?.session.callId;
      if (ownsLiveCall(liveCallId, callId)) {
        nativeCallPip()?.clear(callId);
        client().endCall();
      }
    },
  });
  // The chat under a call with video is in the same window, and Android gives its message field the keyboard back
  // whenever that window regains focus: after a permission question, from the PiP window, when the camera is added.
  useEffect(() => {
    if (collapsed) return;
    Keyboard.dismiss();
    const shown = Keyboard.addListener('keyboardDidShow', () => Keyboard.dismiss());
    return () => shown.remove();
  }, [collapsed, hosted]);
  const pipActive = pip.snapshot.active || pip.snapshot.transitioning;
  const shownError = error || pip.error || camera.state.error;

  const menuVisible = audioMenu && !pipActive;
  useEffect(() => {
    // While the connection is being restored the picture stands still: keep the status and the buttons on screen.
    controls.configure(activeVideo && !recovering, pipActive, menuVisible);
  }, [activeVideo, recovering, pipActive, menuVisible, controls]);
  useEffect(() => () => controls.dispose(), [controls]);

  // Back and the chevron stay inside the app, as in Telegram. Only Home opens the system PiP window.
  function minimize() {
    setAudioMenu(false);
    // Over the lock screen the chats stay hidden until the phone is unlocked.
    void unlockForApp().then(unlocked => { if (unlocked) setCallBar({ collapsed: true }); });
  }
  // A call shows over the lock screen; once the phone locks, the next screen-on must show the call, never the chats.
  useEffect(() => {
    if (Platform.OS !== 'android') return;
    const subscription = AppState.addEventListener('change', state => { if (state === 'background') setCallBar({ collapsed: false }); });
    return () => subscription.remove();
  }, []);
  // The PiP window shows the call, so leaving it must lead back to the call, not to the bar.
  useEffect(() => { if (pipActive) setCallBar({ collapsed: false }); }, [pipActive]);
  useEffect(() => {
    // Minimized, Back belongs to the app's own navigation; the bar reopens the call.
    const subscription = BackHandler.addEventListener('hardwareBackPress', () => {
      if (collapsed) return false;
      minimize();
      return true;
    });
    return () => subscription.remove();
  }, [collapsed]);

  const barName = snapshot.contacts.find(item => item.userId === call?.peerId)?.displayName ?? snapshot.conversations.find(item => item.id === call?.conversationId)?.title ?? t('Contact');
  const barStatus = shownError || (callState === 'incoming' ? t('Incoming call') : callState === 'outgoing' ? (call?.session.callRinging ? t('Ringing…') : t('Calling…')) : recovering ? t('Reconnecting…') : t('In call'));
  useEffect(() => { setCallBar({ name: barName, status: barStatus.toLowerCase() }); }, [barName, barStatus]);
  useEffect(() => { if (callState === 'active') markCallActive(); }, [callState]);

  if (!call || callState === 'idle') return null;
  const contact = snapshot.contacts.find(item => item.userId === call.peerId);
  const conversation = snapshot.conversations.find(item => item.id === call.conversationId);
  const name = contact?.displayName ?? conversation?.title ?? t('Contact');
  const status = callState === 'incoming' ? (call.session.callVideo ? t('Incoming video call') : t('Incoming call')) : callState === 'outgoing' ? (call.session.callRinging ? t('Ringing…') : t('Calling…')) : recovering ? t('Reconnecting…') : t('In call');
  const safetyCode = identity && contact && callId ? callSafetyEmoji(identity.publicKey, contact.publicKey, callId) : '';
  const landscape = width > height;
  const selectedAudio = audio.routes.find(route => route.selected);
  const audioIcon = selectedAudio?.kind === 'bluetooth' ? 'bluetooth' : selectedAudio?.kind === 'earpiece' ? 'ear' : selectedAudio?.kind === 'wired' ? 'headset' : 'volume-high';
  const frontCamera = camera.state.facing !== 'environment';
  const finish = () => {
    controls.interact();
    if (callId) nativeCallPip()?.clear(callId);
    client().endCall();
  };
  // Audio to video and back during the call, as in Telegram: either side, any number of times.
  async function toggleVideo() {
    setVideoBusy(true); setError('');
    try { await client().setCallVideo(!localVideo); } catch (cause) { if (!(cause instanceof AccessDenied)) setError(errorText(cause)); }
    finally { setVideoBusy(false); }
  }
  async function accept() {
    setBusy(true); setError('');
    try { if (!(await answerCurrentSystemCall())) await client().acceptCall(); } catch (cause) { if (!(cause instanceof AccessDenied)) setError(errorText(cause)); }
    finally { setBusy(false); }
  }
  const incoming = callState === 'incoming';
  const ringing = incoming || callState === 'outgoing';
  const muted = call.session.muted || (callState === 'active' && !microphone);
  const controlsStrip = incoming ? <View style={{ flexDirection: 'row', justifyContent: 'space-around', alignSelf: 'stretch', maxWidth: 460 }}>
    <CallButton icon="call" hangUp size={74} color={colors.danger} label={t('Decline call')} title={t('Decline')} onPress={() => { controls.interact(); client().rejectCall(); }} />
    <CallButton icon={call.session.callVideo ? 'videocam' : 'call'} size={74} color="#2EB25C" label={t('Answer call')} title={busy ? t('Connecting…') : t('Answer')} disabled={busy} onPress={() => void accept()} />
  </View> : <View style={styles.callControls}>
    <CallButton icon={muted ? 'mic-off' : 'mic'} label={muted ? t('Unmute microphone') : t('Mute microphone')} title={muted ? t('Unmute') : t('Microphone')} onPress={() => { controls.interact(); if (callState === 'active' && !microphone) access.allow(); else client().setMuted(!call.session.muted); }} />
    {callState === 'active' && <CallButton icon={localVideo ? 'videocam' : 'videocam-off'} checked={localVideo} disabled={videoBusy} label={localVideo ? t('Turn off camera') : t('Turn on camera')} title={t('Camera')} onPress={() => { controls.interact(); void toggleVideo(); }} />}
    {callState === 'active' && camera.state.available && <CallButton icon="camera-reverse" disabled={camera.state.busy} label={t('Switch camera')} title={frontCamera ? t('Rear') : t('Front')} onPress={() => { controls.interact(); void camera.switchCamera(); }} />}
    {captions.supported && callState === 'active' && <CallButton icon="language" checked={captions.view.enabled} label={captions.view.enabled ? t('Turn off captions') : t('Turn on captions')} title={t('Captions')} onPress={() => { controls.interact(); captions.toggle(); }} />}
    {captions.voiceSupported && callState === 'active' && <CallButton icon="megaphone" checked={captions.view.voiceActive} label={captions.view.voice !== 'off' && captions.view.voice !== 'download' ? t('Turn off spoken translation') : t('Turn on spoken translation')} title={t('Voice')} onPress={() => { controls.interact(); captions.toggleVoice(); }} />}
    {audio.supported && <CallButton icon={audioIcon} label={t('Choose audio: {route}', { route: selectedAudio ? audioRouteLabel[selectedAudio.kind] : t('connecting') })} title={t('Audio')} disabled={!audio.active || !audio.routes.length} onPress={() => { controls.interact(); setAudioMenu(true); }} />}
    <CallButton icon="call" hangUp color={colors.danger} label={t('End call')} title={t('End')} onPress={finish} />
  </View>;
  const notice = shownError || (camera.state.busy ? t('Switching camera…') : '');
  const accessNotice = access.notice && <CallAccessNotice settings={access.blocked} onPress={access.allow}
    text={access.notice === 'microphone' ? t('{name} cannot hear you: allow LastCall to use the microphone.', { name }) : t('{name} cannot see you: allow LastCall to use the camera.', { name })} />;
  const notices = <>{!!notice && <Text style={styles.error}>{notice}</Text>}{accessNotice || <PermissionNotice dark />}</>;
  const waiting = <><CallAvatar name={name} id={call.peerId} size={pipActive ? 56 : 120} ringing={false} />{!pipActive && <Text style={[styles.callSubtitle, { marginTop: 16 }]}>{t('Connecting…')}</Text>}</>;
  const panel = <View style={{ flex: 1 }}>
      {!collapsed && <StatusBar style="light" />}
      {video ? <Pressable style={styles.callVideoStage} onPress={() => controls.tap()} accessibilityRole="none">
        {remoteVideo ? <RemoteVideo stream={remote!} style={styles.callVideoFill} waiting={waiting} />
          : <RTCView style={styles.callVideoFill} objectFit="cover" zOrder={0} mirror={frontCamera} pointerEvents="none" streamURL={(local as unknown as NativeMediaStream).toURL()} />}
        {remoteVideo && localVideo && !pipActive && <View pointerEvents="none" style={[styles.callVideoPip, { top: insets.top + (landscape ? 72 : 100), right: insets.right + 16, width: landscape ? 84 : 108, height: landscape ? 116 : 152 }]}>
          <RTCView style={styles.flex} objectFit="cover" zOrder={1} mirror={frontCamera} streamURL={(local as unknown as NativeMediaStream).toURL()} />
        </View>}
        {/* Removed from the tree, not merely transparent, while hidden or in PiP. */}
        {!pipActive && (captions.view.enabled || captions.view.asked) && <View style={{ position: 'absolute', left: insets.left + 12, right: insets.right + 12, bottom: insets.bottom + (controlsVisible ? 150 : 24) }}><CallCaptions view={captions.view} onEnable={captions.toggle} onDecline={captions.decline} /></View>}
        {!pipActive && controlsVisible && <>
          <View style={[styles.callVideoHeader, { paddingTop: insets.top + 12, paddingLeft: insets.left + 20, paddingRight: insets.right + 12 }]}>
            <View style={styles.callVideoHeading}><Text numberOfLines={1} style={styles.callVideoName}>{name}</Text><Text style={styles.callSubtitle}>{status}</Text>{!!safetyCode && <Text numberOfLines={1} adjustsFontSizeToFit style={[styles.callSubtitle, { fontSize: 18 }]}> {t('Verification code: {code}', { code: safetyCode })}</Text>}</View>
            <IconButton name="chevron-down" label={t('Minimize call')} color={colors.white} onPress={() => { controls.interact(); minimize(); }} />
          </View>
          <View style={[styles.callVideoFooter, { paddingBottom: insets.bottom + 16, paddingLeft: insets.left + 16, paddingRight: insets.right + 16 }]}>
            {notices}{controlsStrip}
          </View>
        </>}
      </Pressable> : <SafeAreaView style={[styles.callScreen, callBackground]}>
        {!incoming && !pipActive && <View style={{ position: 'absolute', right: 15, top: insets.top + 10, zIndex: 3 }}><IconButton name="chevron-down" label={t('Minimize call')} color={colors.white} onPress={minimize} /></View>}
        <View style={{ flex: 1, alignSelf: 'stretch', alignItems: 'center', justifyContent: 'center', gap: 10 }}>
          {(pipActive || (!captions.view.enabled && !captions.view.asked)) && <CallAvatar name={name} id={call.peerId} size={pipActive ? 56 : landscape ? 72 : 132} ringing={ringing} />}
          {!pipActive && <><Text numberOfLines={2} style={styles.callName}>{name}</Text><Text style={styles.callSubtitle}>{status}</Text>
            {!incoming && !!safetyCode && <Text style={[styles.callSubtitle, { fontSize: 22 }]}> {t('Verification code: {code}', { code: safetyCode })}</Text>}
            <CallCaptions view={captions.view} onEnable={captions.toggle} onDecline={captions.decline} /></>}
        </View>
        {/* Own camera while the other side is on audio: a small self view, never the main stage. Only the system
            window, where nothing else would be seen, is filled with it, marked as your own. */}
        {callState === 'active' && localVideo && <View pointerEvents="none" style={pipActive ? styles.callVideoFill : [styles.callVideoPip, { top: insets.top + 60, right: insets.right + 16, width: 108, height: 152 }]}>
          <RTCView style={styles.flex} objectFit="cover" zOrder={1} mirror={frontCamera} streamURL={(local as unknown as NativeMediaStream).toURL()} />
          {pipActive && <Text style={{ position: 'absolute', left: 6, bottom: 6, paddingHorizontal: 7, paddingVertical: 2, borderRadius: 9, overflow: 'hidden', backgroundColor: '#00000088', color: colors.white, fontSize: 11 }}>{t('You')}</Text>}
        </View>}
        {!pipActive && <View style={{ alignSelf: 'stretch', alignItems: 'center', gap: 14, paddingBottom: landscape ? 4 : 28 }}>{!incoming && notices}{incoming && !!notice && <Text style={styles.error}>{notice}</Text>}{controlsStrip}</View>}
      </SafeAreaView>}
      {menuVisible && <View style={StyleSheet.absoluteFill}>
        <Pressable style={StyleSheet.absoluteFill} accessibilityRole="button" accessibilityLabel={t('Close audio picker')} onPress={() => setAudioMenu(false)} />
        <View style={{ position: 'absolute', left: insets.left + 20, right: insets.right + 20, bottom: insets.bottom + 110, maxHeight: Math.max(120, height - insets.top - insets.bottom - 135), backgroundColor: '#252332', borderRadius: 20, padding: 16 }}>
          <View style={{ flexDirection: 'row', alignItems: 'center', justifyContent: 'space-between' }}><Text style={{ color: colors.white, fontSize: 18, fontWeight: '600' }}> {t('Call audio')}</Text><IconButton name="close" label={t('Close audio picker')} color={colors.white} onPress={() => setAudioMenu(false)} /></View>
          <ScrollView>
            {audio.routes.map(route => <Pressable key={route.id} accessibilityRole="radio" accessibilityLabel={audioRouteLabel[route.kind]} accessibilityState={{ selected: route.selected, disabled: !!audio.pendingId }} disabled={!!audio.pendingId} onPress={() => void audio.select(route.id)} style={{ minHeight: 48, flexDirection: 'row', alignItems: 'center', gap: 12, opacity: audio.pendingId && audio.pendingId !== route.id ? 0.5 : 1 }}>
              <Icon name={route.selected ? 'radio-button-on' : 'radio-button-off'} color={colors.white} size={23} /><Text style={{ color: colors.white, flex: 1 }}>{audioRouteLabel[route.kind]}{audio.pendingId === route.id ? ` · ${t('connecting…')}` : ''}</Text>
            </Pressable>)}
          </ScrollView>
          {!!audio.error && <Text accessibilityRole="alert" style={[styles.error, { marginTop: 8 }]}>{audio.error}</Text>}
        </View>
      </View>}
    </View>;
  // Android video must live in MainActivity's absolute view tree, never inside an RN Modal,
  // or the native PiP window has no video surface. The panel stays mounted while collapsed.
  if (Platform.OS === 'android' && hosted) {
    return <>
      <View pointerEvents={collapsed ? 'none' : 'auto'} style={[{ position: 'absolute', top: 0, right: 0, bottom: 0, left: 0, zIndex: 10000, elevation: 10000, backgroundColor: '#000' }, collapsed && { display: 'none' }]}>
        {panel}
      </View>
    </>;
  }
  return <>
    <Modal visible={!collapsed} animationType="slide" presentationStyle="fullScreen" supportedOrientations={['portrait', 'landscape']} statusBarTranslucent navigationBarTranslucent onRequestClose={minimize}>
      {panel}
    </Modal>
  </>;
}

