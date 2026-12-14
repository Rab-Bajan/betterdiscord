import type { ModuleFactory } from '../../app/modules/ModuleFactory.ts';
import { AccessPolicy } from '../admin/AccessPolicy.ts';
import { VoiceController } from './VoiceController.ts';
import { VoiceService } from './VoiceService.ts';

/** Override for the legacy `voice` module (voiceHandler.js plus its server.js callbacks), plus the admin force-leave. */
export const voiceModule: ModuleFactory<'voice'> = (deps) => {
  const policy = AccessPolicy.for(deps);
  const controller = new VoiceController(deps.io, new VoiceService(deps.users), deps.presence, {
    onRoomJoined: (socket, channelId) => deps.socketServer.emitRoomState(socket, channelId),
    onUserSpeaking: (socketId, isSpeaking) => deps.module('phobia').handleUserSpeaking(socketId, isSpeaking),
    canJoin: (socket) => {
      const user = deps.users.get(socket.id);
      const mute = user ? policy.mutedUntil(user) : null;
      if (mute) socket.emit('moderation:muted', { until: mute.until, reason: mute.reason });
      return !mute;
    }
  }, {
    voice: deps.logger.child('Voice'),
    webrtc: deps.logger.child('WebRTC Relay'),
    screenShare: deps.logger.child('ScreenShare')
  });
  return { controller, api: { forceLeave: (socketId) => controller.forceLeave(socketId) } };
};

export default voiceModule;
