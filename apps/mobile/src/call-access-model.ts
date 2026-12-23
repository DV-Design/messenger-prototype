/** What the phone may open for a call: the microphone, and the camera when the call has video. */
export interface CallMedia { audio: boolean; video: boolean }
interface CallView { callState?: string; callVideo?: boolean; microphone: boolean; camera: boolean }

/**
 * What an ongoing call still lacks on this phone. A call is answered at once, also without access to the
 * microphone or the camera; the phone then asks for it here. `callVideo` turns false when the person switches
 * the camera off, so a camera they turned off is never asked for again.
 */
export function missingMedia(call: CallView): CallMedia {
  const active = call.callState === 'active';
  return { audio: active && !call.microphone, video: active && !!call.callVideo && !call.camera };
}
export const nothingMissing = (missing: CallMedia) => !missing.audio && !missing.video;

/** Which part to say in the notice: the microphone matters most. */
export function accessNotice(missing: CallMedia, refused: CallMedia): 'microphone' | 'camera' | undefined {
  if (missing.audio) return 'microphone';
  // A camera that was only just turned on by the call itself needs no words; a refused one does.
  return missing.video && refused.video ? 'camera' : undefined;
}
