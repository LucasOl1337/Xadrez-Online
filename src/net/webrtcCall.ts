/**
 * WebRTC camera call between matched strangers.
 * Signaling rides the same WebSocket as chess (offer / answer / ice).
 */

import { wsClient } from './wsClient';
import type { ServerMessage } from './protocol';

/** STUN + public TURN so home/CGNAT peers can still connect. */
const ICE_SERVERS: RTCIceServer[] = [
  { urls: 'stun:stun.l.google.com:19302' },
  { urls: 'stun:stun1.l.google.com:19302' },
  { urls: 'stun:stun2.l.google.com:19302' },
  {
    urls: [
      'turn:openrelay.metered.ca:80',
      'turn:openrelay.metered.ca:80?transport=tcp',
      'turn:openrelay.metered.ca:443',
      'turns:openrelay.metered.ca:443?transport=tcp',
    ],
    username: 'openrelayproject',
    credential: 'openrelayproject',
  },
];

export type CallStatus = 'idle' | 'media' | 'connecting' | 'connected' | 'failed';

type CallListener = (status: CallStatus, detail?: string) => void;

export class WebRtcCall {
  private peer: RTCPeerConnection | null = null;
  private localStream: MediaStream | null = null;
  private remoteStream: MediaStream | null = null;
  private unsub?: () => void;
  private makingOffer = false;
  private polite = false;
  private ignoreOffer = false;
  private listeners: CallListener[] = [];
  private status: CallStatus = 'idle';
  private pendingRemoteCandidates: RTCIceCandidateInit[] = [];
  private localVideoEl: HTMLVideoElement | null = null;
  private remoteVideoEl: HTMLVideoElement | null = null;
  private restartTimer: ReturnType<typeof setTimeout> | null = null;
  private offerAttempts = 0;

  onStatus(listener: CallListener) {
    this.listeners.push(listener);
    listener(this.status);
    return () => {
      this.listeners = this.listeners.filter((l) => l !== listener);
    };
  }

  private setStatus(status: CallStatus, detail?: string) {
    this.status = status;
    this.listeners.forEach((l) => l(status, detail));
  }

  getLocalStream() {
    return this.localStream;
  }

  getRemoteStream() {
    return this.remoteStream;
  }

  /** Start listening for signaling + prepare local camera. */
  async prepare(localVideo?: HTMLVideoElement | null) {
    if (localVideo) this.localVideoEl = localVideo;
    if (!this.unsub) {
      this.unsub = wsClient.onMessage((msg) => {
        void this.onSignal(msg);
      });
    }
    await this.ensureLocalMedia(this.localVideoEl);
  }

  attachLocalVideo(video: HTMLVideoElement | null) {
    this.localVideoEl = video;
    if (video && this.localStream) {
      if (video.srcObject !== this.localStream) video.srcObject = this.localStream;
      void video.play().catch(() => {});
    }
  }

  attachRemoteVideo(video: HTMLVideoElement | null) {
    this.remoteVideoEl = video;
    if (video && this.remoteStream) {
      if (video.srcObject !== this.remoteStream) video.srcObject = this.remoteStream;
      void video.play().catch(() => {});
    }
  }

  async ensureLocalMedia(localVideo?: HTMLVideoElement | null) {
    if (localVideo) this.localVideoEl = localVideo;

    if (this.localStream) {
      const live = this.localStream.getTracks().some((t) => t.readyState === 'live');
      if (live) {
        this.attachLocalVideo(this.localVideoEl);
        return this.localStream;
      }
      this.localStream.getTracks().forEach((t) => t.stop());
      this.localStream = null;
    }

    this.setStatus('media');
    let stream: MediaStream | null = null;
    try {
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 960 }, height: { ideal: 540 }, facingMode: 'user' },
        audio: true,
      });
    } catch {
      // Mic denied / missing — still try video-only so the face shows.
      stream = await navigator.mediaDevices.getUserMedia({
        video: { width: { ideal: 960 }, height: { ideal: 540 }, facingMode: 'user' },
        audio: false,
      });
    }
    this.localStream = stream;
    this.attachLocalVideo(this.localVideoEl);
    return stream;
  }

  /**
   * initiator=true: create offer (first player waiting for stranger).
   * initiator=false: wait for offer; if none arrives, escalate to offer after a short wait.
   */
  async startAs(initiator: boolean, remoteVideo?: HTMLVideoElement | null) {
    this.polite = !initiator;
    this.offerAttempts = 0;
    if (remoteVideo) this.remoteVideoEl = remoteVideo;
    await this.ensurePeer();
    if (initiator) {
      await this.createOffer();
    } else {
      // If the initiator's offer is lost, still try to connect.
      this.scheduleFallbackOffer(2500);
    }
  }

  private scheduleFallbackOffer(ms: number) {
    if (this.restartTimer) clearTimeout(this.restartTimer);
    this.restartTimer = setTimeout(() => {
      if (this.status === 'connected') return;
      if (this.peer?.remoteDescription) return;
      void this.createOffer().catch(() => {});
    }, ms);
  }

  private async ensurePeer() {
    if (this.peer && this.peer.connectionState !== 'closed' && this.peer.connectionState !== 'failed') {
      return this.peer;
    }
    if (this.peer) {
      try { this.peer.close(); } catch { /* ignore */ }
      this.peer = null;
    }

    const stream = await this.ensureLocalMedia(this.localVideoEl);
    const peer = new RTCPeerConnection({
      iceServers: ICE_SERVERS,
      iceCandidatePoolSize: 4,
    });
    this.peer = peer;
    this.pendingRemoteCandidates = [];
    this.setStatus('connecting');

    stream.getTracks().forEach((track) => peer.addTrack(track, stream));

    peer.ontrack = (event) => {
      const remote = event.streams[0] ?? new MediaStream([event.track]);
      this.remoteStream = remote;
      this.attachRemoteVideo(this.remoteVideoEl);
      this.setStatus('connected');
      if (this.restartTimer) {
        clearTimeout(this.restartTimer);
        this.restartTimer = null;
      }
    };

    peer.onicecandidate = (event) => {
      if (event.candidate) {
        wsClient.send({ type: 'ice-candidate', payload: event.candidate.toJSON() });
      }
    };

    peer.onconnectionstatechange = () => {
      if (peer.connectionState === 'connected') {
        this.setStatus('connected');
        return;
      }
      if (peer.connectionState === 'failed') {
        this.setStatus('failed', 'Vídeo falhou — tentando de novo…');
        void this.tryIceRestart();
      } else if (peer.connectionState === 'disconnected') {
        this.setStatus('connecting', 'Vídeo instável…');
        this.scheduleFallbackOffer(1500);
      }
    };

    peer.oniceconnectionstatechange = () => {
      if (peer.iceConnectionState === 'failed') {
        void this.tryIceRestart();
      }
    };

    return peer;
  }

  private async tryIceRestart() {
    if (!this.peer || this.offerAttempts >= 3) {
      this.setStatus('failed', 'Vídeo indisponível nesta rede — o xadrez continua ok.');
      return;
    }
    this.offerAttempts += 1;
    try {
      const offer = await this.peer.createOffer({ iceRestart: true });
      await this.peer.setLocalDescription(offer);
      wsClient.send({ type: 'webrtc-offer', payload: this.peer.localDescription });
      this.setStatus('connecting', 'Reconectando vídeo…');
    } catch {
      this.setStatus('failed', 'Vídeo indisponível nesta rede — o xadrez continua ok.');
    }
  }

  private async createOffer() {
    const peer = await this.ensurePeer();
    this.makingOffer = true;
    try {
      const offer = await peer.createOffer({
        offerToReceiveAudio: true,
        offerToReceiveVideo: true,
      });
      await peer.setLocalDescription(offer);
      wsClient.send({ type: 'webrtc-offer', payload: peer.localDescription });
      this.offerAttempts += 1;
    } finally {
      this.makingOffer = false;
    }
  }

  private async flushPendingCandidates(peer: RTCPeerConnection) {
    if (!peer.remoteDescription) return;
    const batch = this.pendingRemoteCandidates.splice(0, this.pendingRemoteCandidates.length);
    for (const c of batch) {
      try {
        await peer.addIceCandidate(new RTCIceCandidate(c));
      } catch {
        // ignore bad candidates
      }
    }
  }

  private async onSignal(msg: ServerMessage) {
    if (msg.type !== 'webrtc-offer' && msg.type !== 'webrtc-answer' && msg.type !== 'ice-candidate') return;

    try {
      if (msg.type === 'webrtc-offer') {
        const peer = await this.ensurePeer();
        const offerCollision = this.makingOffer || peer.signalingState !== 'stable';
        this.ignoreOffer = !this.polite && offerCollision;
        if (this.ignoreOffer) return;

        if (offerCollision) {
          try {
            await peer.setLocalDescription({ type: 'rollback' });
          } catch {
            // rollback may be unsupported
          }
        }

        await peer.setRemoteDescription(new RTCSessionDescription(msg.payload as RTCSessionDescriptionInit));
        await this.flushPendingCandidates(peer);
        const answer = await peer.createAnswer();
        await peer.setLocalDescription(answer);
        wsClient.send({ type: 'webrtc-answer', payload: peer.localDescription });
      } else if (msg.type === 'webrtc-answer') {
        if (!this.peer) return;
        if (this.peer.signalingState === 'have-local-offer') {
          await this.peer.setRemoteDescription(new RTCSessionDescription(msg.payload as RTCSessionDescriptionInit));
          await this.flushPendingCandidates(this.peer);
        }
      } else if (msg.type === 'ice-candidate') {
        if (!msg.payload) return;
        const init = msg.payload as RTCIceCandidateInit;
        if (!this.peer || !this.peer.remoteDescription) {
          this.pendingRemoteCandidates.push(init);
          return;
        }
        try {
          await this.peer.addIceCandidate(new RTCIceCandidate(init));
        } catch {
          this.pendingRemoteCandidates.push(init);
        }
      }
    } catch (error) {
      this.setStatus('failed', error instanceof Error ? error.message : 'Falha WebRTC');
      this.scheduleFallbackOffer(1200);
    }
  }

  /** Drop peer only — keep camera for quick renegotiation / rejoin. */
  resetPeer() {
    if (this.restartTimer) {
      clearTimeout(this.restartTimer);
      this.restartTimer = null;
    }
    this.peer?.close();
    this.peer = null;
    this.remoteStream = null;
    this.pendingRemoteCandidates = [];
    this.offerAttempts = 0;
    if (this.remoteVideoEl) this.remoteVideoEl.srcObject = null;
    this.setStatus(this.localStream ? 'media' : 'idle');
  }

  hangUp() {
    this.resetPeer();
    this.localStream?.getTracks().forEach((t) => t.stop());
    this.localStream = null;
    if (this.localVideoEl) this.localVideoEl.srcObject = null;
    this.unsub?.();
    this.unsub = undefined;
    this.setStatus('idle');
  }
}

export const webrtcCall = new WebRtcCall();
