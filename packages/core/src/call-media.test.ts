import {describe,expect,it,vi} from 'vitest';
import {PeerSession} from './session.js';

/** As react-native-webrtc: a track added to a stream that came from the peer never reaches the native stream. */
class FakeStream{
 native:any[];
 constructor(public tracks:any[],private remote=false){this.native=[...tracks];}
 getTracks(){return [...this.tracks];}
 getAudioTracks(){return this.tracks.filter(t=>t.kind==='audio');}
 getVideoTracks(){return this.tracks.filter(t=>t.kind==='video');}
 addTrack(track:any){this.tracks.push(track);if(!this.remote)this.native.push(track);}
}
let serial=0;
const track=(kind:'audio'|'video')=>{const value:any={id:kind+(++serial),kind,readyState:'live',enabled:true,stop:()=>{value.readyState='ended';}};return value;};
function fixture(media:(constraints:any)=>Promise<any>=async c=>new FakeStream([...(c.audio?[track('audio')]:[]),...(c.video?[track('video')]:[])])){
 const senders:any[]=[];const pc:any={createDataChannel:()=>({close:()=>{}}),close:()=>{},getSenders:()=>senders,
  addTrack:vi.fn((t:any)=>{const sender={track:t,getParameters:()=>({encodings:[{}]}),setParameters:async()=>{},replaceTrack:async(next:any)=>{sender.track=next;}};senders.push(sender);return sender;}),
  removeTrack:(sender:any)=>{sender.track=null;}};
 const getUserMedia=vi.fn(media);
 const session=new PeerSession({invite:'ab'.repeat(32),serverUrl:'https://example.test',getUserMedia,rtcFactory:()=>pc,createMediaStream:(tracks:any)=>new FakeStream(tracks) as any} as any);
 const internal=session as any;const signals:any[]=[];internal.signal=(body:any)=>{signals.push(body);};internal.negotiate=vi.fn(async()=>{});
 const incoming=(video:boolean)=>{internal.pc=pc;internal.callId='cd'.repeat(16);internal.callVideo=video;internal.change({callState:'incoming',callExpiresAt:Date.now()+20000});};
 return {session,internal,pc,signals,getUserMedia,incoming};
}
describe('video that starts during a call',()=>{
 it('gives the screen a stream that really holds the camera of the other side, also without a stream in the event',async()=>{
  const f=fixture();f.internal.role='responder';f.internal.makePeer([]);
  const audio=track('audio'),first=track('video'),second=track('video');
  f.pc.ontrack({track:audio,streams:[new FakeStream([audio],true)]});
  const voice=f.session.getSnapshot().remoteStream as any;
  f.pc.ontrack({track:first,streams:[]});
  const video=f.session.getSnapshot().remoteStream as any;
  expect(video).not.toBe(voice);expect(video.native).toEqual([audio,first]);
  // The same camera again (off and on): nothing changes. Another track replaces the old one, which would show black.
  f.pc.ontrack({track:first,streams:[]});expect(f.session.getSnapshot().remoteStream).toBe(video);
  f.pc.ontrack({track:second,streams:[]});expect((f.session.getSnapshot().remoteStream as any).native).toEqual([audio,second]);
  clearInterval(f.internal.statsTimer);
 });
});
describe('answering without the microphone or the camera',()=>{
 it('answers at once with nothing open and adds the microphone and the camera later',async()=>{
  const f=fixture();f.incoming(true);
  await f.session.acceptCall({audio:false,video:false});
  expect(f.getUserMedia).not.toHaveBeenCalled();expect(f.session.getSnapshot().callState).toBe('active');
  expect(f.signals.map(s=>s.kind)).toEqual(['call-accept']);
  await f.session.openCallMedia(true);
  expect(f.pc.addTrack).toHaveBeenCalledTimes(2);expect(f.session.getSnapshot().localStream!.getTracks().map(t=>t.kind)).toEqual(['audio','video']);
  f.session.endCall();
 });
 it('a refused or busy camera answers with the microphone only; a refused microphone still answers',async()=>{
  const camera=fixture(async c=>{if(c.video)throw new DOMException('no','NotAllowedError');return new FakeStream([track('audio')]);});
  camera.incoming(true);await camera.session.acceptCall();
  expect(camera.session.getSnapshot()).toMatchObject({callState:'active'});expect(camera.session.getSnapshot().localStream!.getTracks().map(t=>t.kind)).toEqual(['audio']);camera.session.endCall();
  const nothing=fixture(async()=>{throw new DOMException('no','NotAllowedError');});
  nothing.incoming(false);await nothing.session.acceptCall();
  expect(nothing.session.getSnapshot().callState).toBe('active');expect(nothing.session.getSnapshot().localStream).toBeUndefined();
  // Refused again from the call screen: the call goes on.
  await expect(nothing.session.openCallMedia()).rejects.toThrow('no');expect(nothing.session.getSnapshot().callState).toBe('active');nothing.session.endCall();
 });
 it('a camera turned on first keeps working when the microphone is allowed later',async()=>{
  const f=fixture();f.incoming(false);await f.session.acceptCall({audio:false,video:false});
  await f.session.setVideo(true);const camera=f.session.getSnapshot().localStream!.getVideoTracks()[0];
  await f.session.openCallMedia();
  expect(f.session.getSnapshot().localStream!.getTracks().map(t=>t.kind)).toEqual(['audio','video']);expect(f.session.getSnapshot().localStream!.getVideoTracks()[0]).toBe(camera);expect(camera!.readyState).toBe('live');f.session.endCall();
 });
 it('a call cancelled while the phone asks for access stays cancelled',async()=>{
  let refuse!:(error:Error)=>void;const f=fixture(()=>new Promise((_resolve,reject)=>{refuse=reject;}));f.incoming(false);
  const answer=f.session.acceptCall();f.session.endCall();refuse(new Error('denied'));
  await expect(answer).rejects.toThrow();expect(f.session.getSnapshot().callState).toBe('idle');expect(f.signals.some(s=>s.kind==='call-accept')).toBe(false);
 });
});
