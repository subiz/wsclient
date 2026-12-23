var {xhrsend, randomString, reportCallbackError} = require('./common.js')
const startReceiverQuality = require('./receiver-quality.js')
const servers = {
	iceServers: [{urls: ['stun:stun.l.google.com:19302']}],
}

// env = {RTCPeerConnection, RTCIceCandidate, RTCSessionDescription, setTimeout, clearTimeout, setInterval, clearInterval, jsonify, parseJSON}
function WebRTCConn(options) {
	let {apiUrl, access_token, accid, agid, realtime, callAPI, env, onTrack, onEvent, collect} = options
	// Application callbacks must never interrupt signaling or resource cleanup.
	let protect =
		(cb) =>
		(...args) => {
			try {
				let result = cb && cb(...args)
				if (result && result.then) env.Promise.resolve(result).catch(reportCallbackError)
			} catch (err) {
				reportCallbackError(err)
			}
		}
	onEvent = protect(onEvent)
	onTrack = protect(onTrack)
	collect = protect(collect)
	if (!apiUrl) apiUrl = 'https://callcenter.subiz.com.vn/wc/'

	let dead = false
	callAPI = callAPI || xhrsend // allow hook
	let parseJSON = (str) => {
		try {
			return env.JSON.parse(str)
		} catch (e) {}
	}
	let jsonify = (str) => {
		try {
			return env.JSON.stringify(str)
		} catch (e) {}
	}
	// A refused request answers {"error": code}; callers and the UI key on that code.
	let responseError = (body, fallback) => {
		let data = typeof body === 'string' ? parseJSON(body) : body
		let code = data && data.error
		return typeof code === 'string' && code ? code : fallback
	}
	let serverCalls = {}
	// Every per-call request carries the same identity. Values are always encoded:
	// call IDs and tokens come from outside this module.
	let enc = (value) => encodeURIComponent(value === undefined || value === null ? '' : value)
	let callQuery = (callid, connId) =>
		`x-access-token=${enc(access_token)}` +
		(connId ? `&connection_id=${enc(connId)}` : '') +
		`&call_id=${enc(callid)}&account_id=${enc(accid)}`

	let call2Connection = {}
	let dialingRequest = {}
	let answerRequest = {}
	let endRequest = {}
	let callLegs = Object.create(null)
	let publish

	// ICE consent is the primary liveness signal. Inbound RTP is only a secondary signal:
	// the server sends a frame every 20ms on an active call, silence included, so a long
	// gap means its media path is gone even though ICE still answers.
	// The server ends a connection 20s after it turns disconnected; waiting longer here
	// would only keep showing a call the server has already released.
	const disconnectGraceMs = 20000
	const rtpStaleMs = 90000
	const inviteStaleMs = 120000
	const keepaliveIntervalMs = 10000
	const setupTimeoutMs = options.setupTimeoutMs > 0 ? options.setupTimeoutMs : 60000
	let operations = new Set()

	let sessionsByCall = {}
	let sessionsByConn = {}

	let getSessionByCall = (callid) => {
		if (!callid) return undefined
		return sessionsByCall[callid]
	}

	let getSessionByConn = (connId) => {
		if (!connId) return undefined
		return sessionsByConn[connId]
	}

	let getConnIdByCall = (callid) => {
		let session = getSessionByCall(callid)
		return (session && session.connId) || call2Connection[callid]
	}

	// Server trả `api_url` trong response /listen|/call = node đang neo
	// PeerConnection. Client pin session vào đó: các request per-call sau
	// (finish/ice/answer/dtmf/refer/hangup) đi thẳng node neo, khỏi qua hop proxy
	// gateway. Server không trả api_url (single node/dev) -> giữ nguyên apiUrl.
	let apiHostSuffixes = options.apiHostSuffixes || ['.subiz.com.vn']
	let normalizeApiBase = (u) => {
		if (!u || typeof u != 'string') return undefined
		if (u.slice(0, 8) != 'https://') return undefined
		let host = u.slice(8).split('/')[0].split(':')[0].toLowerCase()
		if (!host) return undefined
		let ok = false
		apiHostSuffixes.map((sfx) => {
			if (!sfx) return
			sfx = sfx.toLowerCase()
			if (sfx[0] == '.') {
				if (host.length > sfx.length && host.slice(-sfx.length) == sfx) ok = true
			} else if (host == sfx) ok = true
		})
		if (!ok) return undefined
		return u[u.length - 1] == '/' ? u : u + '/'
	}

	// chỉ nhận host thuộc whitelist — token nằm trong query string, nghe theo một
	// api_url giả là dâng token cho host lạ
	let pinSessionApiBase = (connId, body) => {
		let data = typeof body == 'string' ? parseJSON(body) : body
		let base = normalizeApiBase(data && data.api_url)
		let session = getSessionByConn(connId)
		if (!base || !session) return
		if (session.apiBase != base) console.info('[webrtc]', 'PIN API HOST', 'call_id', session.callid, base)
		session.apiBase = base
	}

	let apiBaseFor = (callid) => {
		let session = getSessionByCall(callid)
		return (session && session.apiBase) || apiUrl
	}

	// POST per-call: ưu tiên host đã pin; lỗi MẠNG (status 0/-1, không phải 4xx/5xx)
	// thì bỏ pin và thử lại một lần qua gateway mặc định — gateway vẫn proxy về
	// home được nên không bao giờ tệ hơn trước khi pin
	let postPerCall = (callid, path, body, cb, completeAfterHangup = false, send = callAPI) => {
		if (dead) return cb && cb(jsonify({error: 'shutdown'}), -1)
		let owner = getSessionByCall(callid)
		let base = apiBaseFor(callid)
		send('post', base + path, body, (respBody, code) => {
			if (dead || (owner && getSessionByCall(callid) !== owner)) {
				// Successful REFER ends the initiating leg before its HTTP response can arrive.
				if (completeAfterHangup) cb(respBody, code)
				return
			}
			if ((!code || code < 0) && base != apiUrl) {
				console.warn('[webrtc]', 'PINNED HOST UNREACHABLE -> FALLBACK GATEWAY', 'call_id', callid, base)
				let session = getSessionByCall(callid)
				if (session && session.apiBase == base) session.apiBase = undefined
				return send('post', apiUrl + path, body, cb || function () {})
			}
			cb && cb(respBody, code)
		})
	}

	let ensureSession = (callid) => {
		if (!callid) return undefined
		let session = sessionsByCall[callid]
		if (!session) {
			session = {
				callid,
				connId: undefined,
				peer: undefined,
				localStream: undefined,
				remoteStream: undefined,
				status: 'new',
			}
			sessionsByCall[callid] = session
		}
		return session
	}

	let bindSessionConnection = (callid, connId, peer) => {
		let session = ensureSession(callid)
		if (!session) return undefined
		let connOwner = getSessionByConn(connId)
		if (connOwner && connOwner !== session && connOwner.callid && connOwner.callid != callid) {
			console.warn(
				'[webrtc]',
				'SKIP bind connection owned by another call',
				'call_id',
				callid,
				'conn_id',
				connId,
				'owner_call_id',
				connOwner.callid,
			)
			return undefined
		}
		if (session.connId && session.connId != connId && sessionsByConn[session.connId] === session) {
			delete sessionsByConn[session.connId]
		}
		session.connId = connId
		if (peer) session.peer = peer
		if (connId) {
			sessionsByConn[connId] = session
			call2Connection[callid] = connId
		}
		return session
	}

	let applySessionMuted = (session) => {
		if (!session || !session.localStream) return
		session.localStream.getAudioTracks().forEach((track) => {
			try {
				track.enabled = !session.muted
			} catch (e) {}
		})
	}

	let isCallEndedLocally = (callid) => {
		if (!callid) return false
		let call = serverCalls[callid]
		let session = getSessionByCall(callid)
		return !!endRequest[callid] || (session && session.cancelled) || (call && call.status == 'ended')
	}

	let rememberCall = (callid) => {
		if (!callLegs[callid]) callLegs[callid] = {seenAt: env.Date.now(), boundaryAt: 0}
		return callLegs[callid]
	}

	let expireCall = (call_info = {}) => {
		let callid = call_info.call_id
		if (!callid || isCallEndedLocally(callid)) return
		let call = Object.assign({}, dialingRequest[callid], serverCalls[callid], call_info, {
			call_id: callid,
			status: 'ended',
			ended: call_info.ended || env.Date.now(),
			hangup_code: call_info.hangup_code || 'cancel',
		})
		serverCalls[callid] = call
		publish({
			created: env.Date.now(),
			type: 'call_ended',
			data: {call_info: call},
		})
		return call
	}

	let clearDisconnectTimer = (session) => {
		if (!session || !session.disconnectTimer) return
		if (env.clearTimeout) env.clearTimeout(session.disconnectTimer)
		else env.clearInterval(session.disconnectTimer)
		session.disconnectTimer = undefined
		session.disconnectedAt = undefined
	}

	// The server counts this connection as a party to the call once it is the caller's,
	// or once an answer was sent for it. Ending such a call here must tell the server,
	// or the other party waits on dead air until ICE times out there. An invitation
	// that was never answered is left alone: releasing it declines the call on every
	// device of this agent.
	let ownsServerCall = (session) => !!session && !!session.listenAccepted && !!(session.outbound || session.answerSent)

	let expireTransportSession = (session, hangupCode) => {
		if (!session || session.transportEnded || isCallEndedLocally(session.callid)) return
		session.transportEnded = true
		clearDisconnectTimer(session)
		let release = ownsServerCall(session) && [session.callid, apiBaseFor(session.callid), rememberCall(session.callid), session.connId]
		expireCall({
			call_id: session.callid,
			device_id: session.connId,
			hangup_code: hangupCode,
		})
		if (release) signalHangup(...release)
	}

	let handlePeerStateChange = (callid, connId, peer) => {
		let session = getSessionByConn(connId)
		if (!session || session.callid != callid || session.peer !== peer || session.transportEnded) return
		let state = peer.connectionState
		let iceState = peer.iceConnectionState
		let now = env.Date.now()
		let connected = state == 'connected' || iceState == 'connected' || iceState == 'completed'
		let failed = state == 'failed' || iceState == 'failed'
		let closed = state == 'closed' || iceState == 'closed'
		let disconnected = state == 'disconnected' || iceState == 'disconnected'

		if (failed || closed) {
			return expireTransportSession(session, failed ? 'webrtc_transport_failed' : 'webrtc_transport_closed')
		}

		if (disconnected) {
			if (session.disconnectTimer) return
			session.disconnectedAt = now
			session.disconnectTimer = env.setTimeout(() => {
				let current = getSessionByConn(connId)
				if (!current || current.peer !== peer || current.transportEnded) return
				let currentState = peer.connectionState
				let currentIceState = peer.iceConnectionState
				if (currentState != 'disconnected' && currentIceState != 'disconnected') {
					clearDisconnectTimer(current)
					return
				}
				expireTransportSession(current, 'webrtc_disconnected_timeout')
			}, disconnectGraceMs)
			return
		}

		if (connected) {
			session.everConnected = true
			session.lastTransportHealthyAt = now
		}
		clearDisconnectTimer(session)
	}

	let getLocalEndedCall = (callid) => {
		return (
			this.matchCall(callid) || {
				call_id: callid,
				ended: endRequest[callid] || env.Date.now(),
				status: 'ended',
				hangup_code: 'cancel',
			}
		)
	}

	// to receive incoming call
	env.Promise.resolve()
		.then(() => realtime.subscribe([`webrtc.account.${accid}.agent.${agid}`]))
		.catch(reportCallbackError)

	let initSession = (callid, op) => {
		op.check()
		let connId = 'webrtc' + randomString(20)
		let peer = new env.RTCPeerConnection(servers)
		// call này đã có session gắn connection khác (listenCall rồi mới answerCall,
		// hoặc retry join): phải đóng connection cũ trước khi bind cái mới — peer bị
		// thay không tự chết, ICE/mic của nó tiếp tục chạy (leak)
		let prev = getSessionByCall(callid)
		// A replaced setup may already have removed its session. The operation kept its mute state.
		let prevMuted = prev ? prev.muted : op.muted
		if (prev && prev.peer && prev.connId && prev.connId != connId) {
			cleanupConnection(prev.connId, 'replaced')
		}
		op.connId = connId
		let session = bindSessionConnection(callid, connId, peer)
		if (session) {
			session.status = 'connecting'
			if (prevMuted !== undefined) session.muted = prevMuted
		}
		peer.ontrack = (event) => {
			let session = getSessionByConn(connId)
			// session.peer !== peer: connection này đã bị thay bởi lần bind mới hơn —
			// track của nó là track mồ côi, không được đưa lên UI
			if (!session || session.peer !== peer || isCallEndedLocally(session.callid)) {
				if (event.streams && event.streams[0]) stopStream(event.streams[0])
				return
			}
			if (event.streams && event.streams[0]) session.remoteStream = event.streams[0]
			onTrack && onTrack(event)
		}
		let onPeerStateChange = () => handlePeerStateChange(callid, connId, peer)
		peer.onconnectionstatechange = onPeerStateChange
		peer.oniceconnectionstatechange = onPeerStateChange
		waitForRemoteDescription[connId] = new env.Promise((rs) => (readyToSendCandidateResolve[connId] = rs))

		peer.onicecandidate = (event) => {
			if (!event.candidate) return
			if (dead || getSessionByConn(connId) !== session || isCallEndedLocally(callid)) return
			postPerCall(
				callid,
				'ice-candidates?' + callQuery(callid, connId),
				jsonify(event.candidate),
			)
		}

		return session
	}

	let operationError = (code) => Object.assign(new Error(String(code)), {code})

	// One operation spans microphone acquisition, subscription, SDP/ICE and the
	// final signaling response. Its identity survives session replacement/cleanup.
	let createOperation = (callid) => {
		let op = {callid, leg: rememberCall(callid), waits: new Set(), aborters: new Set()}
		op.check = () => {
			if (dead || op.reason) throw operationError(op.reason || 'shutdown')
			if (isCallEndedLocally(callid)) throw operationError('call_ended')
			if (op.connId && getConnIdByCall(callid) !== op.connId) throw operationError('replaced')
		}
		op.clearDeadline = () => {
			env.clearTimeout(op.timer)
			op.timer = undefined
		}
		op.cancel = (reason) => {
			if (op.reason) return
			op.reason = reason
			op.clearDeadline()
			for (let abort of op.aborters) abort()
			for (let reject of op.waits) reject(operationError(reason))
			op.waits.clear()
		}
		op.wait = async (promise) => {
			let cancelWait
			try {
				const value = await new env.Promise((resolve, reject) => {
					cancelWait = reject
					op.waits.add(cancelWait)
					env.Promise.resolve(promise).then(resolve, reject)
					op.check()
				})
				op.check()
				return value
			} finally {
				op.waits.delete(cancelWait)
			}
		}
		op.dispose = () => {
			op.clearDeadline()
			for (let abort of op.aborters) abort()
			operations.delete(op)
		}
		operations.add(op)
		return op
	}

	let startOperation = (callid) => {
		for (let previous of operations) {
			if (previous.callid === callid) previous.cancel('replaced')
		}
		let op = createOperation(callid)
		// The replaced operation's cleanup can delete the session before this one binds a connection.
		op.muted = getSessionByCall(callid)?.muted
		op.timer = env.setTimeout(() => op.cancel('setup_timeout'), setupTimeoutMs)
		return op
	}

	let acquireStream = (op, stream) =>
		op.wait(
			env.Promise.resolve(stream).then((stream) => {
				// Permission prompts cannot be aborted. Dispose of their late streams.
				if (dead || op.reason || isCallEndedLocally(op.callid)) {
					stopStream(stream)
					throw operationError(op.reason || (dead ? 'shutdown' : 'call_ended'))
				}
				op.stream = stream
				if (!stream || !stream.getAudioTracks().some((track) => track.readyState !== 'ended'))
					throw operationError('no_stream')
				return stream
			}),
		)

	let requestForOperation = async (op, url, body) => {
		op.check()
		let transport
		const abort = () => {
			op.aborters.delete(abort)
			try {
				if (typeof transport === 'function') transport()
				else transport?.abort?.()
			} catch (err) {
				reportCallbackError(err)
			}
		}
		op.aborters.add(abort)
		try {
			const response = new env.Promise((resolve) => {
				transport = callAPI('post', url, body, (body, code) => {
					op.aborters.delete(abort)
					resolve({body, code})
				})
			})
			// A custom transport can cancel the operation before returning its abort handle.
			if (op.reason) abort()
			return await op.wait(response)
		} finally {
			op.aborters.delete(abort)
		}
	}

	let postForOperation = async (op, path, body) => {
		let base = apiBaseFor(op.callid)
		let out = await requestForOperation(op, base + path, body)
		op.check()
		if ((!out.code || out.code < 0) && base !== apiUrl) {
			let session = getSessionByConn(op.connId)
			if (session) session.apiBase = undefined
			out = await requestForOperation(op, apiUrl + path, body)
		}
		return out
	}

	let startKeepalive = (session) => {
		const {callid, connId} = session
		const path = 'keepalive?' + callQuery(callid, connId)
		let stopped = false
		let pending
		const cancelPending = () => {
			const request = pending
			pending = undefined
			if (request && request.abort) request.abort()
		}
		const stop = () => {
			stopped = true
			env.clearInterval(timer)
			cancelPending()
		}
		const send = () => {
			if (stopped || dead || session.transportEnded || getSessionByConn(connId) !== session || isCallEndedLocally(callid)) return stop()
			// Give a stalled request one interval. Custom transports without abort must finish first.
			if (pending && !pending.abort) return
			cancelPending()
			if (stopped) return
			const request = {}
			pending = request
			try {
				const handle = callAPI('post', apiBaseFor(callid) + path, undefined, (body, code) => {
					if (pending !== request) return
					pending = undefined
					if (code !== 400 && code !== 409) return
					const data = typeof body === 'string' ? parseJSON(body) : body
					if (data && ((code === 400 && data.error === 'unknown_connection') || (code === 409 && data.error === 'call_ended'))) stop()
				})
				if (typeof handle === 'function') request.abort = protect(handle)
				else if (handle && handle.abort) request.abort = protect(() => handle.abort())
				if (stopped && request.abort) request.abort()
			} catch (err) {
				if (pending === request) pending = undefined
				reportCallbackError(err)
			}
		}
		const timer = env.setInterval(send, keepaliveIntervalMs)
		session.stopKeepalive = stop
		send()
	}

	// dial = {number, from_number} of an outbound call. Telling the server at listen time
	// lets it anchor the PeerConnection on the node that owns the number, instead of
	// relaying narrowband audio between two nodes once /call reveals it.
	let connectOperation = async (op, stream, talk, dial) => {
		op.check()
		op.stream = stream
		let session = initSession(op.callid, op)
		session.localStream = stream
		session.outbound = !!dial // only makeCall dials
		applySessionMuted(session)
		// Older servers deliver the offer only on this topic, so it must be live before listen.
		let subscribed = await op.wait(
			realtime.subscribe([`webrtc.account.${accid}.agent.${agid}.webrtc_connection.${session.connId}`]),
		)
		op.check()
		if (subscribed && subscribed.error) throw operationError(subscribed.error)
		session.status = 'joining'
		let started = env.Date.now()
		let url = apiUrl + 'listen?' + callQuery(op.callid, session.connId)
		if (talk) url += '&talk=true'
		if (dial && dial.number) url += `&number=${enc(dial.number)}&from_number=${enc(dial.from_number)}`
		let out = await requestForOperation(op, url)
		op.check()
		collect(talk ? 'join_call' : 'listen_call', op.callid, env.Date.now() - started)
		if (out.code !== 200) throw operationError(responseError(out.body, 'listen_failed'))
		session.listenAccepted = true
		let listened = parseJSON(out.body)
		pinSessionApiBase(session.connId, listened)
		startKeepalive(session)
		// A current server returns the offer here, so media setup no longer waits for realtime.
		if (listened && listened.offer && listened.offer.sdp) applyOffer(session.connId, listened.offer)
		while (true) {
			op.check()
			let peer = session.peer
			if (!peer || peer.signalingState === 'closed') throw operationError('closed')
			if (peer.connectionState === 'failed' || peer.iceConnectionState === 'failed') throw operationError('failed')
			if (peer.iceConnectionState === 'connected' || peer.iceConnectionState === 'completed') break
			let timer
			try {
				await op.wait(
					new env.Promise((resolve) => {
						timer = env.setTimeout(resolve, 100)
					}),
				)
			} finally {
				env.clearTimeout(timer)
			}
		}
		op.check()
		session.status = 'connected'
		if (session.peer.getStats) {
			const path = 'quality?' + callQuery(op.callid, session.connId)
			session.stopQuality = startReceiverQuality(
				env,
				session.peer,
				(body, cb) => callAPI('post', apiBaseFor(session.callid) + path, jsonify(body), cb),
				() => serverCalls[op.callid]?.status === 'active',
			)
		}
		return session
	}

	let failOperation = (op, err) => {
		let reason = (err && (err.code || err.message)) || err || 'setup_failed'
		let current = getSessionByCall(op.callid)
		let replaced = reason === 'replaced' || callLegs[op.callid] !== op.leg || (current && current.connId !== op.connId)
		let base = apiBaseFor(op.callid)
		let owned = current?.connId === op.connId && ownsServerCall(current)
		if (op.connId && current?.connId === op.connId) cleanupConnection(op.connId)
		stopStream(op.stream)
		if (!dead && !replaced && reason !== 'call_ended' && !isCallEndedLocally(op.callid)) {
			expireCall({call_id: op.callid, hangup_code: String(reason)})
			// The server still holds a connection that will never carry media. Release it.
			let abandoned = reason === 'setup_timeout' || reason === 'finish_failed' || reason === 'negotiation_failed'
			// A lost /call or /answer response leaves the outcome unknown: the server may be
			// ringing the customer, or may have bridged them to this closed connection.
			if ((abandoned || owned) && op.connId) signalHangup(op.callid, base, op.leg, current?.listenAccepted ? op.connId : undefined)
		}
		return reason
	}

	// The SDP exchange failed, so ICE can never connect. End the setup now rather than
	// leave the user waiting for the setup deadline. An established call is left alone:
	// only its renegotiation failed and the media it already has keeps flowing.
	let failSetup = (connId, reason) => {
		let session = getSessionByConn(connId)
		let ice = session && session.peer && session.peer.iceConnectionState
		if (!session || ice === 'connected' || ice === 'completed') return
		for (let op of operations) {
			if (op.connId === connId) op.cancel(reason)
		}
	}

	let readyToSendCandidateResolve = {}
	let waitForRemoteDescription = {}
	let negotiationQueue = {} // connId -> promise chain, xử lý tuần tự các renegotiation offer
	let stopStream = (stream, retained) => {
		if (!stream) return
		let liveTracks = retained && retained.getTracks()
		stream.getTracks().forEach((track) => {
			if (liveTracks && liveTracks.includes(track)) return
			try {
				track.stop()
				track.enabled = false
			} catch (e) {}
		})
	}

	let cleanupConnection = (connId, reason = 'call_ended') => {
		if (!connId) return
		let session = getSessionByConn(connId)
		let peer = session && session.peer
		if (session) {
			session.transportEnded = true
			if (session.stopKeepalive) session.stopKeepalive()
			if (session.stopQuality) session.stopQuality()
			clearDisconnectTimer(session)
		}
		if (peer) {
			if (peer.getSenders) {
				peer.getSenders().forEach((sender) => {
					try {
						if (sender.track) sender.track.stop()
					} catch (e) {}
					if (sender.replaceTrack) {
						let promise = sender.replaceTrack(null)
						if (promise && promise.catch) promise.catch(() => {})
					}
				})
			}
			if (peer.getReceivers) {
				peer.getReceivers().forEach((receiver) => {
					try {
						if (receiver.track) receiver.track.stop()
					} catch (e) {}
				})
			}
			if (peer.getTransceivers) {
				peer.getTransceivers().forEach((transceiver) => {
					try {
						if (transceiver.stop && peer.signalingState !== 'closed') transceiver.stop()
					} catch (e) {}
				})
			}
			try {
				if (peer.signalingState !== 'closed') peer.close()
			} catch (e) {}
		}

		if (session) {
			stopStream(session.localStream)
			stopStream(session.remoteStream)
			if (answerRequest[session.callid]?.connId === connId) delete answerRequest[session.callid]
			session.peer = undefined
			session.localStream = undefined
			session.remoteStream = undefined
			session.status = 'ended'
			delete sessionsByConn[connId]
			if (session.callid && sessionsByCall[session.callid] === session) delete sessionsByCall[session.callid]
		}
		delete waitForRemoteDescription[connId]
		delete readyToSendCandidateResolve[connId]
		delete negotiationQueue[connId]
		for (let op of operations) {
			if (op.connId === connId) op.cancel(reason)
		}
	}

	let cleanEndedCall = () => {
		if (dead) return env.clearInterval(_endcalInterval)
		const cutoff = env.Date.now() - 60000
		const expired = (call) => !call || (call.status === 'ended' && (call.ended || 0) < cutoff)
		for (const [id, ended] of Object.entries(endRequest)) {
			if (ended < cutoff) delete endRequest[id]
		}
		for (const [id, call] of Object.entries(serverCalls)) {
			if (expired(call)) delete serverCalls[id]
		}
		for (const records of [dialingRequest, call2Connection]) {
			for (const id of Object.keys(records)) {
				if (expired(this.matchCall(id))) delete records[id]
			}
		}
		for (const [id, leg] of Object.entries(callLegs)) {
			if (serverCalls[id] || dialingRequest[id] || answerRequest[id] || getSessionByCall(id)) continue
			if (leg.seenAt < cutoff) delete callLegs[id]
		}
	}
	let _endcalInterval = env.setInterval(cleanEndedCall, 120000)

	let refreshRtpStats = (session) => {
		let peer = session && session.peer
		if (!peer || !peer.getStats || session.transportEnded) return
		let statsPromise
		try {
			statsPromise = peer.getStats()
		} catch (e) {
			return
		}
		if (!statsPromise || !statsPromise.then) return
		statsPromise
			.then((reports) => {
				if (!reports || !reports.forEach || session.peer !== peer || session.transportEnded) return
				// Only received packets count. The microphone keeps sending whether or not
				// anyone is there, so sent packets would hide a dead inbound path forever.
				let packets = 0
				let hasRtpReport = false
				reports.forEach((report) => {
					if (report.type != 'inbound-rtp') return
					let kind = report.kind || report.mediaType
					if (kind && kind != 'audio') return
					hasRtpReport = true
					packets += Number(report.packetsReceived || 0)
				})
				if (!hasRtpReport) return
				let now = env.Date.now()
				// A renegotiation may replace the RTP stream and reset counters. Any counter
				// change, including a decrease, is therefore evidence of fresh media activity.
				if (session.rtpPackets === undefined || packets != session.rtpPackets) session.lastRtpAt = now
				if (session.rtpObservedAt === undefined) session.rtpObservedAt = now
				session.rtpPackets = packets

				let call = serverCalls[session.callid] || dialingRequest[session.callid] || {}
				let isInvite =
					!call.status ||
					call.status == 'new' ||
					call.status == 'dialing' ||
					call.status == 'ringing' ||
					call.status == 'pending'
				let lastRtpAt = session.lastRtpAt || session.rtpObservedAt
				if (!isInvite && session.everConnected && lastRtpAt && now - lastRtpAt > rtpStaleMs) {
					expireTransportSession(session, 'webrtc_rtp_timeout')
				}
			})
			.catch(() => {})
	}

	let checkCallLiveness = () => {
		if (dead) return env.clearInterval(_livenessInterval)
		let now = env.Date.now()
		Object.keys(sessionsByCall).map((callid) => {
			let session = sessionsByCall[callid]
			if (!session || !session.peer) return
			handlePeerStateChange(callid, session.connId, session.peer)
			refreshRtpStats(session)
		})

		let calls = Object.assign({}, dialingRequest, serverCalls)
		Object.keys(calls).map((callid) => {
			let call = calls[callid]
			if (!call || call.status == 'ended' || getSessionByCall(callid)) return
			let leg = rememberCall(callid)
			let isInvite =
				!call.status ||
				call.status == 'new' ||
				call.status == 'dialing' ||
				call.status == 'ringing' ||
				call.status == 'pending'
			if (isInvite && now - leg.seenAt > inviteStaleMs) {
				expireCall({call_id: callid, hangup_code: 'invite_timeout'})
			}
		})
	}
	let _livenessInterval = env.setInterval(checkCallLiveness, 5000)

	let closeCallLeg = (callid, reason) => {
		delete dialingRequest[callid]
		delete answerRequest[callid]
		let session = getSessionByCall(callid)
		if (session?.connId) {
			session.cancelled = true
			session.status = 'ended'
			cleanupConnection(session.connId, reason)
		} else {
			// A call muted before setup has no connection to close.
			delete sessionsByCall[callid]
		}
		for (let op of operations) {
			if (op.callid === callid) op.cancel(reason)
		}
	}

	publish = (ev) => {
		let direction = ev.data && ev.data.call_info && ev.data.call_info.direction
		if (direction == 'incoming') ev.data.call_info.direction = 'inbound'
		if (direction == 'outgoing') ev.data.call_info.direction = 'outbound'
		if (ev.type == 'call_ended') {
			let callid = ev.data.call_info.call_id
			let leg = rememberCall(callid)
			if (!leg.endedCall) leg.endedCall = Object.assign({}, ev.data.call_info, {status: 'ended'})
			closeCallLeg(callid, 'call_ended')
		}
		onEvent && onEvent(ev)
	}

	this.shutdown = () => {
		if (dead) return
		dead = true
		let callids = new Set(Object.keys(sessionsByCall))
		let releases = Object.keys(sessionsByConn)
			.map((connId) => sessionsByConn[connId])
			.filter(ownsServerCall)
			.map((session) => [session.callid, apiBaseFor(session.callid), rememberCall(session.callid), session.connId])
		env.clearInterval(_livenessInterval)
		env.clearInterval(_endcalInterval)
		for (let op of operations) {
			callids.add(op.callid)
			op.cancel('shutdown')
		}
		Object.keys(sessionsByConn).map((connId) => cleanupConnection(connId, 'shutdown'))
		for (let callid of callids) expireCall({call_id: callid, hangup_code: 'shutdown'})
		// Closing the peers ends these calls here; the server must not keep the other party waiting.
		for (let release of releases) signalHangup(...release)
	}

	let callSnapshot = (callid) => {
		let call = serverCalls[callid] || dialingRequest[callid]
		if (endRequest[callid] && call && call.status != 'ended') {
			call = Object.assign({}, call, {
				call_id: callid,
				ended: endRequest[callid],
				status: 'ended',
				hangup_code: 'cancel',
			})
		}
		if (answerRequest[callid]) call = Object.assign({}, call, {answer_requested: answerRequest[callid].requestedAt})
		let direction = call && call.direction
		// copy-on-write: call có thể vẫn là object gốc trong serverCalls/dialingRequest
		if (direction == 'incoming') call = Object.assign({}, call, {direction: 'inbound'})
		if (direction == 'outgoing') call = Object.assign({}, call, {direction: 'outbound'})

		return call
	}

	this.matchCall = (callid) => {
		if (callid && callid !== '*' && callid !== '-') return callSnapshot(callid)
		const calls = {}
		const ids = new Set([...Object.keys(serverCalls), ...Object.keys(dialingRequest)])
		for (const id of ids) calls[id] = callSnapshot(id)
		return calls
	}

	// debug only, dump internal state so we can see why a call disappears from the store
	this.debugState = () => {
		let calls = {}
		Object.keys(serverCalls).map((callid) => {
			let call = serverCalls[callid] || {}
			calls[callid] = {
				status: call.status,
				direction: call.direction,
				device_id: call.device_id,
				started: call.started,
				answered: call.answered,
				ended: call.ended,
				hangup_code: call.hangup_code,
			}
		})

		let sessions = {}
		Object.keys(sessionsByCall).map((callid) => {
			let ss = sessionsByCall[callid] || {}
			let peer = ss.peer
			sessions[callid] = {
				conn_id: ss.connId,
				status: ss.status,
				cancelled: !!ss.cancelled,
				peer: !!peer,
				connection: peer && peer.connectionState,
				ice: peer && peer.iceConnectionState,
				signaling: peer && peer.signalingState,
				ever_connected: !!ss.everConnected,
				disconnected_at: ss.disconnectedAt,
				last_transport_healthy_at: ss.lastTransportHealthyAt,
				last_rtp_at: ss.lastRtpAt,
				rtp_packets: ss.rtpPackets,
				local_stream: !!ss.localStream,
				remote_stream: !!ss.remoteStream,
				muted: !!ss.muted,
			}
		})

		return {
			api_url: apiUrl,
			server_calls: calls,
			dialing_requests: Object.keys(dialingRequest),
			end_requests: Object.keys(endRequest),
			answer_requests: Object.keys(answerRequest),
			call2conn: Object.assign({}, call2Connection),
			sessions,
		}
	}

	this.expireCall = expireCall

	// applyOffer answers a server offer. negid is the realtime event that carried it,
	// absent for the offer of a listen response.
	let applyOffer = (connId, offer, negid) => {
		let session = getSessionByConn(connId)
		let peer = session && session.peer
		if (!offer || !peer || isCallEndedLocally(session && session.callid)) return
		// A current server sends the first offer twice: with the listen response and
		// over realtime. Answering it again would renegotiate a settled connection.
		if (session.offerSdp === offer.sdp) return
		session.offerSdp = offer.sdp
		// Xử lý TUẦN TỰ các offer trên cùng connection: 2 offer chồng nhau mà cùng
		// setRemoteDescription là dính InvalidStateError (glare). Re-fetch session/
		// peer bên trong vì đến lượt chạy thì connection có thể đã bị thay/đóng.
		let handleOffer = () => {
			let session = getSessionByConn(connId)
			let peer = session && session.peer
			if (!peer || isCallEndedLocally(session.callid)) return
			return peer
				.setRemoteDescription(offer)
				.then(() => {
					let resolveReadyToSendCandidate = readyToSendCandidateResolve[connId]
					session = getSessionByConn(connId)
					if (!session || isCallEndedLocally(session.callid) || !resolveReadyToSendCandidate) return
					resolveReadyToSendCandidate()
					peer = session.peer
					let stream = session.localStream
					if (!peer) return
					stream &&
						stream.getTracks().forEach((track) => {
							let replaced = false
							peer.getSenders().forEach((sender) => {
								if (!sender.track) return
								if (sender.track.kind != track.kind) return
								sender.replaceTrack(track)
								replaced = true
							})

							if (!replaced) {
								peer.addTrack(track, stream)
							}
						})
					return peer.createAnswer()
				})
				.then((answer) => {
					if (!answer) return
					session = getSessionByConn(connId)
					peer = session && session.peer
					if (!peer || isCallEndedLocally(session && session.callid)) return
					return peer.setLocalDescription(answer).then(() => {
						if (
							dead ||
							getSessionByConn(connId) !== session ||
							session.peer !== peer ||
							isCallEndedLocally(session.callid)
						)
							return
						// call_id: server dùng để log theo cuộc gọi
						let path = 'finish?' + callQuery(session.callid, connId) + `&version=2&negotiation_id=${enc(negid)}`
						postPerCall(session.callid, path, jsonify(answer), function (body, code) {
							if (code === 200) return
							console.error('[webrtc]', 'CANNOT FINISH', connId, code, body)
							failSetup(connId, 'finish_failed')
						})
					})
				})
		}
		negotiationQueue[connId] = (negotiationQueue[connId] || env.Promise.resolve()).then(handleOffer).catch((err) => {
			console.error('[webrtc]', 'NEGOTIATION FAILED', connId, err)
			failSetup(connId, 'negotiation_failed')
		})
	}

	realtime.onEvent((ev) => {
		if (dead) return
		if (!ev || !ev.type || !ev.data) return

		if (ev.type == 'webrtc_candidate_added') {
			let ice_candidate = ev && ev.data && ev.data.webrtc_message && ev.data.webrtc_message.ice_candidate
			let connId = ev && ev.data && ev.data.webrtc_message && ev.data.webrtc_message.connection_id
			if (!connId) return
			if (!ice_candidate) return
			let waitRemoteDescription = waitForRemoteDescription[connId]
			let session = getSessionByConn(connId)
			let peer = session && session.peer

			if (!peer || !waitRemoteDescription || isCallEndedLocally(session && session.callid)) {
				console.info('[webrtc]', 'IGNORE CANDIDATE FOR CLOSED CONNECTION', connId)
				return
			}

			return waitRemoteDescription
				.then(() => {
					let session = getSessionByConn(connId)
					let peer = session && session.peer
					if (!peer || isCallEndedLocally(session && session.callid)) return
					let candidate = parseJSON(ice_candidate)
					if (!candidate) return
					return peer.addIceCandidate(candidate)
				})
				.catch((err) => {
					// không catch thì thành unhandled rejection; candidate hỏng chỉ cần log
					console.error('[webrtc]', 'ADD CANDIDATE FAILED', connId, err)
				})
		}

		if (ev.type == 'webrtc_negotiation_offered') {
			let jsonoffer = ev && ev.data && ev.data.webrtc_message && ev.data.webrtc_message.offer
			let connId = ev && ev.data && ev.data.webrtc_message && ev.data.webrtc_message.connection_id
			// let negid = ev && ev.data && ev.data.webrtc_message && ev.data.webrtc_message.negotiation_id
			applyOffer(connId, parseJSON(jsonoffer), ev.id)
			return
		}

		let call_info = ev.data.call_info || {}
		let callid = call_info.call_id
		if (!callid) return
		let leg = rememberCall(callid)
		let type = ev.type
		if (ev.created && ev.created < leg.boundaryAt) return
		if (type === 'call_invited') {
			if (agid == call_info.from_number) return // ignore our own invite
			if (call_info.transfer_to && ev.created) {
				// A transfer rings a fresh leg of the same customer call. A previous
				// decline on this device must not suppress the new invitation.
				if (ev.created <= leg.boundaryAt) return
				// An answer started from a push notification can precede its first realtime invite.
				if (serverCalls[callid] || dialingRequest[callid] || leg.endedCall) {
					closeCallLeg(callid, 'replaced')
					delete call2Connection[callid]
					delete endRequest[callid]
					leg = {seenAt: env.Date.now()}
					callLegs[callid] = leg
				}
				leg.boundaryAt = ev.created
			}
			serverCalls[callid] = call_info
			return publish(ev)
		}

		if (type === 'call_ended' || type === 'call_invite_expired') {
			if (type === 'call_invite_expired' && getSessionByConn(call_info.device_id)) return
			// Only server timestamps order events. A local decline uses the device clock.
			if (ev.created) leg.boundaryAt = ev.created
			leg.seenAt = env.Date.now()
			let wasEnded = isCallEndedLocally(callid)
			serverCalls[callid] = call_info
			if (type === 'call_invite_expired') return publish(Object.assign({}, ev, {type: 'call_ended'}))
			if (wasEnded) return // already ended and published locally, ignore duplicate server event
			return publish(ev)
		}

		let connId = call_info.device_id
		let session = getSessionByConn(connId)
		let peer = session && session.peer
		if (!peer) return
		if (type == 'call_ringing' || type == 'call_joined') {
			session = bindSessionConnection(callid, connId, peer)
			if (!session) return
			if (ev.created) leg.boundaryAt = ev.created
			session.status = call_info.status
			serverCalls[callid] = call_info
			return publish(ev)
		}
	})

	this.makeCall = async (number, fromnumber, streamPm, callid, campaignid, outboundcallentryid, channel) => {
		if (!callid) callid = 'webcall-' + randomString(30)
		if (dead || isCallEndedLocally(callid)) {
			if (streamPm && streamPm.then) env.Promise.resolve(streamPm).then(stopStream, reportCallbackError)
			return dead ? {error: 'shutdown'} : getLocalEndedCall(callid)
		}
		if (!streamPm || !streamPm.then) return {error: 'no_stream'}
		let op = startOperation(callid)
		let now = env.Date.now()
		let call = {
			account_id: accid,
			call_id: callid,
			direction: 'outbound',
			channel: channel || 'call',
			member_id: agid,
			started: now,
			status: 'dialing',
			to_number: number,
			from_number: fromnumber,
			mic: 'waiting',
		}
		dialingRequest[callid] = call
		publish({created: now, type: 'call_ringing', data: {call_info: {call_id: callid}}})
		try {
			let stream = await acquireStream(op, streamPm)
			op.check()
			call.mic = 'ready'
			publish({created: now, type: 'call_ringing', data: {call_info: {call_id: callid}}})
			let session = await connectOperation(op, stream, true, {number, from_number: fromnumber})
			op.check()
			let path = 'call?' + callQuery(callid, session.connId) + `&number=${enc(number)}&from_number=${enc(fromnumber)}`
			if (channel) path += `&channel=${encodeURIComponent(channel)}`
			if (outboundcallentryid) path += `&outbound_call_entry_id=${encodeURIComponent(outboundcallentryid)}`
			if (campaignid) path += `&campaign_id=${encodeURIComponent(campaignid)}`
			let out = await postForOperation(op, path)
			op.check()
			if (out.code !== 200) throw operationError(responseError(out.body, 'call_failed'))
			let body = parseJSON(out.body)
			pinSessionApiBase(session.connId, body)
			if (body && body.call_id) {
				let current = serverCalls[callid]
				// call_joined can arrive before the HTTP snapshot taken at dial time.
				serverCalls[callid] = current?.status === 'active' && body.status !== 'ended'
					? Object.assign({}, body, current)
					: body
				delete dialingRequest[callid]
			}
			op.clearDeadline() // The call can now last indefinitely, until an end event.
			if (body && body.status === 'ended') {
				publish({created: env.Date.now(), type: 'call_ended', data: {call_info: body}})
				return op.leg.endedCall
			}
			await op.wait(new env.Promise(() => {})) // publish(call_ended) settles this wait
		} catch (err) {
			let reason = failOperation(op, err)
			return reason === 'call_ended' ? op.leg.endedCall || getLocalEndedCall(callid) : {error: reason}
		} finally {
			op.dispose()
		}
	}

	let signalHangup = (callid, base, leg, connId) => {
		if (callLegs[callid] !== leg) return
		let path = 'hangup?' + callQuery(callid, connId)
		try {
			callAPI('post', base + path, undefined, (body, code) => {
				if (!dead && callLegs[callid] === leg && (!code || code < 0) && base !== apiUrl) {
					try {
						callAPI('post', apiUrl + path, undefined, () => {})
					} catch (err) {
						reportCallbackError(err)
					}
				}
			})
		} catch (err) {
			reportCallbackError(err)
		}
	}

	this.hangupCall = (callid) => {
		if (dead || !callid || isCallEndedLocally(callid)) return
		endRequest[callid] = env.Date.now()
		let call = serverCalls[callid] || {call_id: callid}
		serverCalls[callid] = call
		call.status = 'ended'
		call.hangup_code = 'cancel'
		call.ended = env.Date.now()
		let hangupBase = apiBaseFor(callid)
		let session = getSessionByCall(callid)
		let connId = session?.listenAccepted ? session.connId : undefined
		let leg = rememberCall(callid)
		publish({created: env.Date.now(), type: 'call_ended', data: {call_info: Object.assign({}, call)}})
		signalHangup(callid, hangupBase, leg, connId)
	}

	let join = async (callid, stream, cb, talk) => {
		if (dead || isCallEndedLocally(callid)) {
			stopStream(stream)
			protect(cb)(dead ? 'shutdown' : 'call_ended')
			return
		}
		let op = startOperation(callid)
		op.stream = stream
		try {
			let session = await connectOperation(op, stream, talk)
			op.check()
			op.dispose()
			protect(cb)(undefined, session.connId)
		} catch (err) {
			let reason = failOperation(op, err)
			protect(cb)(reason, op.connId)
		} finally {
			op.dispose()
		}
	}

	this.listenCall = (callid, cb) => join(callid, undefined, cb, false)
	this.joinCall = (callid, stream, cb) => join(callid, stream, cb, true)

	let performAnswer = async (op, source) => {
		const {callid} = op
		try {
			if (typeof source === 'function') {
				op.check()
				source = source()
			}
			let stream = await acquireStream(op, source)
			let session = await connectOperation(op, stream, true)
			op.check()
			let path = 'answer?' + callQuery(callid, session.connId)
			session.answerSent = true
			let out = await postForOperation(op, path)
			op.check()
			if (out.code !== 200) throw operationError(responseError(out.body, 'answer_failed'))
			return {body: parseJSON(out.body)}
		} catch (err) {
			if (answerRequest[callid] === op) delete answerRequest[callid]
			return {error: failOperation(op, err)}
		} finally {
			op.dispose()
		}
	}

	this.answerCall = async (callid, source) => {
		if (dead || isCallEndedLocally(callid)) {
			if (typeof source !== 'function') env.Promise.resolve(source).then(stopStream, reportCallbackError)
			return {error: dead ? 'shutdown' : 'call_ended'}
		}
		const previous = answerRequest[callid]
		if (previous) {
			// A caller-supplied stream can share tracks with the first answer.
			if (typeof source !== 'function') {
				env.Promise.all([source, previous.stream || previous.answerResult])
					.then(([extra]) => stopStream(extra, previous.stream))
					.catch(reportCallbackError)
			}
			return previous.answerResult
		}
		const op = startOperation(callid)
		// A ringing listener can answer again synchronously. Share the result before notifying it.
		let resolveAnswer
		op.answerResult = new env.Promise((resolve) => { resolveAnswer = resolve })
		op.requestedAt = env.Date.now()
		answerRequest[callid] = op
		publish({created: op.requestedAt, type: 'call_ringing', data: {call_info: {call_id: callid}}})
		resolveAnswer(performAnswer(op, source))
		return op.answerResult
	}

	this.sendDtmf = async (key, callid) => {
		if (dead) return {error: 'shutdown'}
		if (isCallEndedLocally(callid)) return {error: 'call_ended'}
		let connId = getSessionByCall(callid)?.connId
		if (!connId) return {body: {}}
		let op = createOperation(callid)
		op.connId = connId
		try {
			let path = 'dtmf?' + callQuery(callid, connId) + `&key=${enc(key)}`
			let out = await postForOperation(op, path)
			op.check()
			let body = parseJSON(out.body)
			return out.code === 200 ? {body} : {error: body}
		} catch (err) {
			return {error: err.code || err.message || 'dtmf_failed'}
		} finally {
			op.dispose()
		}
	}

	this.attendedTransfer = (callid, action, number, consultationId) => {
		let connId = getConnIdByCall(callid)
		if (!connId || dead || isCallEndedLocally(callid) || this.matchCall(callid)?.status !== 'active') {
			return env.Promise.resolve({error: 'unknown_connection'})
		}
		let path = 'attended-transfer?' + callQuery(callid, connId) + '&action=' + enc(action)
		if (number) path += '&number=' + encodeURIComponent(number)
		if (consultationId) path += '&consultation_id=' + encodeURIComponent(consultationId)
		return new env.Promise((resolve) => {
			const timeoutMs = 20000
			const deadline = env.Date.now() + timeoutMs
			let pending
			const timeout = () => {
				const handle = pending && pending.handle
				pending = undefined
				env.clearTimeout(timer)
				resolve({error: 'transfer_timeout'})
				if (typeof handle === 'function') protect(handle)()
				else if (handle && handle.abort) protect(() => handle.abort())()
			}
			const timer = env.setTimeout(timeout, timeoutMs)
			const send = (method, url, body, cb) => {
				if (env.Date.now() >= deadline) return timeout()
				// A synchronous pinned-host failure can start the fallback before callAPI returns.
				const attempt = {}
				pending = attempt
				try {
					attempt.handle = callAPI(method, url, body, (raw, code) => {
						if (pending !== attempt) return
						if (env.Date.now() >= deadline) return timeout()
						pending = undefined
						cb(raw, code)
					})
				} catch (err) {
					if (pending !== attempt) return
					pending = undefined
					env.clearTimeout(timer)
					resolve({error: 'transfer_failed'})
				}
			}
			postPerCall(callid, path, undefined, (raw, code) => {
				env.clearTimeout(timer)
				let state = parseJSON(raw)
				resolve(code === 200 && state && state.phase ? state : {error: (state && state.error) || 'transfer_failed'})
			}, true, send)
		})
	}

	this.transferCall = (tonumber, callid) =>
		new env.Promise((rs) => {
			if (!callid) return rs({})
			let connId = getConnIdByCall(callid)
			if (!connId) return rs({body: {}})
			let start = env.Date.now()
			let path = 'refer?' + callQuery(callid, connId) + `&number=${enc(tonumber)}`
			postPerCall(callid, path, undefined, (body, code) => {
				collect('transfer_call', callid, env.Date.now() - start)
				body = parseJSON(body)
				return code != 200 ? rs({error: body}) : rs({body})
			}, true)
		})

	this.setCallMuted = (callid, muted) => {
		if (dead) return {error: 'shutdown'}
		let session = ensureSession(callid)
		if (!session) return {error: 'call_not_found'}
		session.muted = !!muted
		applySessionMuted(session)
		return {body: {muted: session.muted}}
	}

	this.isCallMuted = (callid) => {
		let session = getSessionByCall(callid)
		return !!(session && session.muted)
	}
}

module.exports = WebRTCConn
