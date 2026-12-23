const test = require('node:test')
const path = require('node:path')
const fs = require('node:fs'),
	vm = require('node:vm'),
	assert = require('node:assert/strict')
const {createRequire} = require('node:module')
const requireWS = createRequire(path.join(__dirname, 'webrtc.js'))
function environment({connected = false, throwEnded = false, subscribe, setupTimeoutMs} = {}) {
	let now = 100000,
		id = 0,
		seq = 0,
		micCalls = 0
	const timers = new Map(),
		peers = [],
		requests = [],
		events = [],
		listeners = [],
		tracks = [],
		errors = []
	const consoleMock = {info() {}, warn() {}, error() {}, log() {}}
	const schedule = (fn, ms, repeat, args) => {
		const tid = ++id
		timers.set(tid, {fn, at: now + ms, repeat, args})
		return tid
	}
	class Peer {
		constructor() {
			this.connectionState = connected ? 'connected' : 'new'
			this.iceConnectionState = connected ? 'connected' : 'new'
			this.signalingState = 'stable'
			this.senders = []
			peers.push(this)
		}
		getSenders() {
			return this.senders
		}
		getReceivers() {
			return []
		}
		getTransceivers() {
			return []
		}
		close() {
			this.connectionState = this.iceConnectionState = this.signalingState = 'closed'
		}
		addTrack(track) {
			this.senders.push({
				track,
				replaceTrack(t) {
					this.track = t
					return Promise.resolve()
				},
			})
		}
		setRemoteDescription() {
			return Promise.resolve()
		}
		createAnswer() {
			return Promise.resolve({type: 'answer', sdp: 'test'})
		}
		setLocalDescription() {
			return Promise.resolve()
		}
		addIceCandidate() {
			return Promise.resolve()
		}
	}
	function stream() {
		const track = {
			kind: 'audio',
			readyState: 'live',
			enabled: true,
			stop() {
				this.readyState = 'ended'
				this.stops = (this.stops || 0) + 1
			},
		}
		tracks.push(track)
		return {getTracks: () => [track], getAudioTracks: () => [track], clone: () => stream()}
	}
	const env = {
		Promise,
		JSON,
		Date: class extends Date {
			static now() {
				return now
			}
		},
		RTCPeerConnection: Peer,
		setTimeout: (fn, ms, ...args) => schedule(fn, ms, 0, args),
		clearTimeout: (id) => timers.delete(id),
		setInterval: (fn, ms, ...args) => schedule(fn, ms, ms, args),
		clearInterval: (id) => timers.delete(id),
		document: {
			createElement() {
				return {}
			},
			body: {appendChild() {}},
		},
		navigator: {
			mediaDevices: {
				getUserMedia() {
					micCalls++
					return Promise.resolve(stream())
				},
			},
		},
	}
	const transport = (method, url, body, cb) => {
		const req = {method, url, body, cb}
		requests.push(req)
		return {
			abort() {
				req.aborted = true
			},
		}
	}
	const rt = {
		subscribe(topics) {
			return subscribe ? subscribe(topics) : Promise.resolve({})
		},
		onEvent(cb) {
			listeners.push(cb)
		},
	}
	const realCommon = requireWS('./common.js')
	const common = {
		...realCommon,
		reportCallbackError(err) {
			errors.push(err)
		},
		xhrsend: transport,
		randomString: () => String(++seq).padStart(20, 'a'),
	}
	const ctx = {
		module: {exports: {}},
		console: consoleMock,
		require: (name) => (name === './common.js' ? common : requireWS(name)),
	}
	vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'webrtc.js'), 'utf8'), ctx)
	const WebRTC = ctx.module.exports
	const rtc = new WebRTC({
		setupTimeoutMs,
		env,
		accid: 'ac-test',
		agid: 'ag-test',
		access_token: 'ac-test_ag-test_secret',
		realtime: rt,
		callAPI: transport,
		onEvent(ev) {
			events.push(ev)
			if (throwEnded && ev.type === 'call_ended') throw Error('consumer error')
		},
	})
	async function flush() {
		for (let i = 0; i < 40; i++) await Promise.resolve()
	}
	async function tick(ms) {
		await flush()
		let end = now + ms
		for (let n = 0; n < 20000; n++) {
			let next = [...timers].filter(([, t]) => t.at <= end).sort((a, b) => a[1].at - b[1].at)[0]
			if (!next) {
				now = end
				await flush()
				return
			}
			let [tid, t] = next
			now = t.at
			if (t.repeat) t.at += t.repeat
			else timers.delete(tid)
			t.fn(...t.args)
			await flush()
		}
		throw Error('timer limit')
	}
	function take(path) {
		const req = requests.find((r) => !r.taken && new URL(r.url).pathname.endsWith('/' + path))
		assert.ok(req, 'missing ' + path)
		req.taken = true
		return req
	}
	function emit(ev) {
		for (const cb of listeners) cb(ev)
	}
	function phone() {
		const context = {
			...env,
			window: env,
			document: env.document,
			navigator: env.navigator,
			console: consoleMock,
			module: {exports: {}},
			require(name) {
				if (name === './common.js') return common
				if (name === './webrtc.js') return WebRTC
				if (name === './realtime.js')
					return function () {
						return rt
					}
				throw Error(name)
			},
		}
		vm.runInNewContext(fs.readFileSync(path.join(__dirname, 'webphone.js'), 'utf8'), context)
		return new context.module.exports('ac-test_ag-test_secret', rt)
	}
	return {
		rtc,
		rt,
		env,
		peers,
		requests,
		events,
		tracks,
		errors,
		stream,
		flush,
		tick,
		take,
		emit,
		phone,
		micCalls: () => micCalls,
		timerCount: () => timers.size,
	}
}

function ended(h, request, code = 'normal') {
	const callid = new URL(request.url).searchParams.get('call_id')
	h.emit({
		type: 'call_ended',
		data: {call_info: {call_id: callid, status: 'ended', hangup_code: code, ended: h.env.Date.now()}},
	})
}

function keepalives(h) {
	return h.requests.filter((request) => new URL(request.url).pathname === '/wc/keepalive')
}

for (const side of ['client', 'server']) {
	test('outbound keepalive stops on ' + side + ' hangup', async () => {
		const h = environment()
		const result = h.rtc.makeCall('to', 'from', Promise.resolve(h.stream()), 'outbound')
		await h.flush()
		const listen = h.take('listen')
		await h.tick(10000)
		assert.equal(keepalives(h).length, 0)
		listen.cb('{"api_url":"https://node.subiz.com.vn/wc/"}', 200)
		await h.flush()
		const first = h.take('keepalive')
		const url = new URL(first.url)
		assert.equal(first.method, 'post')
		assert.equal(url.origin, 'https://node.subiz.com.vn')
		for (const key of ['account_id', 'call_id', 'connection_id', 'x-access-token']) {
			assert.equal(url.searchParams.get(key), new URL(listen.url).searchParams.get(key))
		}
		first.cb('', -1)
		h.peers[0].iceConnectionState = 'connected'
		h.rtc.setCallMuted('outbound', true)
		await h.tick(9999)
		h.take('call').cb('{}', 200)
		assert.equal(keepalives(h).length, 1)
		await h.tick(1)
		const pending = h.take('keepalive')
		assert.equal(pending.url, first.url)
		if (side === 'client') h.rtc.hangupCall('outbound')
		else ended(h, listen)
		assert.equal(pending.aborted, true)
		pending.cb('{}', 200)
		await h.tick(60000)
		assert.equal((await result).status, 'ended')
		assert.equal(keepalives(h).length, 2)
		h.rtc.shutdown()
	})
}

test('late listen response after a local hangup cannot start keepalive', async () => {
	const h = environment()
	h.rtc.joinCall('early', h.stream(), () => {})
	await h.flush()
	const listen = h.take('listen')
	h.rtc.hangupCall('early')
	listen.cb('{}', 200)
	await h.tick(30000)
	assert.equal(keepalives(h).length, 0)
	h.rtc.shutdown()
})

for (const [code, error] of [[400, 'unknown_connection'], [409, 'call_ended']]) {
	test('keepalive stops only for the connection reported as ' + error, async () => {
		const h = environment({connected: true})
		for (const id of ['first', 'second']) {
			h.rtc.joinCall(id, h.stream(), () => {})
			await h.flush()
			h.take('listen').cb('{}', 200)
			await h.flush()
		}
		h.take('keepalive').cb(JSON.stringify({error}), code)
		const stalled = h.take('keepalive')
		await h.tick(10000)
		assert.equal(stalled.aborted, true)
		stalled.cb(JSON.stringify({error}), code)
		const next = h.take('keepalive')
		assert.equal(next.url, stalled.url)
		next.cb('{}', 200)
		await h.tick(10000)
		assert.deepEqual(keepalives(h).map((r) => new URL(r.url).searchParams.get('call_id')),
			['first', 'second', 'second', 'second'])
		h.rtc.shutdown()
	})
}

test('late response from replaced join cannot close the new connection', async () => {
	const h = environment({connected: true}),
		results = []
	h.rtc.joinCall('same', h.stream(), (err) => results.push(['old', err]))
	await h.flush()
	const old = h.take('listen')
	h.rtc.joinCall('same', h.stream(), (err) => results.push(['new', err]))
	await h.flush()
	const current = h.take('listen')
	assert.equal(old.aborted, true)
	old.cb('{}', 200)
	await h.flush()
	assert.equal(h.peers[1].connectionState, 'connected')
	assert.deepEqual(results, [['old', 'replaced']])
	current.cb('{}', 200)
	await h.flush()
	assert.deepEqual(results, [
		['old', 'replaced'],
		['new', undefined],
	])
	h.rtc.shutdown()
})

test('replaced ICE waiter does not close the new peer', async () => {
	const h = environment(),
		results = []
	h.rtc.joinCall('same', h.stream(), (err) => results.push(err))
	await h.flush()
	h.take('listen').cb('{}', 200)
	await h.flush()
	h.rtc.joinCall('same', h.stream(), (err) => results.push(err))
	await h.tick(200)
	assert.deepEqual(results, ['replaced'])
	assert.equal(h.peers[1].connectionState, 'new')
	assert.equal(h.rtc.debugState().sessions.same.peer, true)
	h.rtc.shutdown()
	await h.flush()
	assert.equal(h.timerCount(), 0)
})

for (const stage of ['microphone', 'subscribe', 'listen', 'ice', 'call']) {
	test('setup deadline covers ' + stage + ' and ignores late completion', async () => {
		let resolveMic, resolveSub
		const h = environment({
			connected: stage === 'call',
			subscribe(topics) {
				if (stage === 'subscribe' && topics[0].includes('webrtc_connection'))
					return new Promise((r) => {
						resolveSub = r
					})
				return Promise.resolve({})
			},
		})
		const source = h.stream()
		const streamPm =
			stage === 'microphone'
				? new Promise((r) => {
						resolveMic = r
					})
				: Promise.resolve(source)
		const result = h.rtc.makeCall('to', 'from', streamPm, 'deadline')
		await h.flush()
		let request
		if (stage === 'listen' || stage === 'ice' || stage === 'call') request = h.take('listen')
		if (stage === 'ice' || stage === 'call') {
			request.cb('{}', 200)
			await h.flush()
		}
		if (stage === 'call') request = h.take('call')
		await h.tick(60000)
		assert.equal((await result).error, 'setup_timeout')
		if (stage === 'listen' || stage === 'call') assert.equal(request.aborted, true)
		if (resolveMic) resolveMic(source)
		if (resolveSub) resolveSub({})
		if (request) request.cb('{}', 200)
		await h.flush()
		assert.equal(source.getTracks()[0].readyState, 'ended')
		assert.equal(Object.keys(h.rtc.debugState().sessions).length, 0)
		assert.equal(h.rtc.matchCall('deadline').status, 'ended')
		const count = h.requests.length
		await h.tick(180000)
		assert.equal(h.requests.length, count)
		h.rtc.shutdown()
		assert.equal(h.timerCount(), 0)
	})
}

test('setup budget is shared across stages', async () => {
	const h = environment({connected: true})
	let resolveMic
	const result = h.rtc.makeCall(
		'to',
		'from',
		new Promise((r) => {
			resolveMic = r
		}),
		'budget',
	)
	await h.tick(30000)
	resolveMic(h.stream())
	await h.flush()
	const listen = h.take('listen')
	await h.tick(25000)
	listen.cb('{}', 200)
	await h.flush()
	const call = h.take('call')
	await h.tick(5000)
	assert.equal((await result).error, 'setup_timeout')
	assert.equal(call.aborted, true)
	h.rtc.shutdown()
})

test('successful outbound setup cancels deadline but still resolves on hangup', async () => {
	const h = environment({connected: true})
	let settled = false
	const result = h.rtc.makeCall('to', 'from', Promise.resolve(h.stream()), 'long-call').then((out) => {
		settled = true
		return out
	})
	await h.flush()
	h.take('listen').cb('{}', 200)
	await h.flush()
	const call = h.take('call')
	call.cb('{}', 200)
	await h.tick(180000)
	assert.equal(settled, false)
	assert.equal(h.peers[0].connectionState, 'connected')
	ended(h, call)
	assert.equal((await result).status, 'ended')
	assert.equal(h.peers[0].connectionState, 'closed')
	h.rtc.shutdown()
})

for (const stage of ['microphone', 'subscribe', 'listen', 'ice', 'call', 'active']) {
	test('shutdown settles ' + stage + ' and suppresses late work', async () => {
		let resolveMic, resolveSub
		const h = environment({
			connected: stage === 'call' || stage === 'active',
			subscribe(topics) {
				if (stage === 'subscribe' && topics[0].includes('webrtc_connection'))
					return new Promise((r) => {
						resolveSub = r
					})
				return Promise.resolve({})
			},
		})
		const source = h.stream()
		const result = h.rtc.makeCall(
			'to',
			'from',
			stage === 'microphone'
				? new Promise((r) => {
						resolveMic = r
					})
				: Promise.resolve(source),
			'shutdown',
		)
		await h.flush()
		let request
		if (!['microphone', 'subscribe'].includes(stage)) request = h.take('listen')
		if (['ice', 'call', 'active'].includes(stage)) {
			request.cb('{}', 200)
			await h.flush()
		}
		if (['call', 'active'].includes(stage)) request = h.take('call')
		if (stage === 'active') {
			request.cb('{}', 200)
			await h.flush()
		}
		h.rtc.shutdown()
		assert.equal((await result).error, 'shutdown')
		const count = h.requests.length
		if (resolveMic) resolveMic(source)
		if (resolveSub) resolveSub({})
		if (request) request.cb('{}', 200)
		await h.tick(180000)
		assert.equal(h.requests.length, count)
		assert.equal(source.getTracks()[0].readyState, 'ended')
		assert.equal(h.timerCount(), 0)
		assert.equal(Object.keys(h.rtc.debugState().sessions).length, 0)
	})
}

test('answer request has a deadline and cannot restore a canceled call', async () => {
	const h = environment({connected: true})
	const result = h.rtc.answerCall('answer', h.stream())
	await h.flush()
	h.take('listen').cb('{}', 200)
	await h.flush()
	const answer = h.take('answer')
	await h.tick(60000)
	assert.equal((await result).error, 'setup_timeout')
	assert.equal(answer.aborted, true)
	answer.cb('{}', 200)
	await h.flush()
	assert.equal(h.peers[0].connectionState, 'closed')
	h.rtc.shutdown()
})

for (const cause of ['local', 'remote']) {
	test('ending a pending answer returns call_ended: ' + cause, async () => {
		const h = environment({connected: true})
		const source = h.stream()
		const result = h.rtc.answerCall('answer', source)
		await h.flush()
		h.take('listen').cb('{}', 200)
		await h.flush()
		const answer = h.take('answer')
		if (cause === 'local') h.rtc.hangupCall('answer')
		else ended(h, answer)
		assert.equal((await result).error, 'call_ended')
		assert.equal(answer.aborted, true)
		assert.equal(source.getTracks()[0].readyState, 'ended')
		assert.equal(h.peers[0].connectionState, 'closed')
		answer.cb('{}', 200)
		await h.flush()
		assert.equal(h.rtc.matchCall('answer').status, 'ended')
		h.rtc.shutdown()
		assert.equal(h.timerCount(), 0)
	})
}

test('throwing call-ended callback cannot suppress server hangup', async () => {
	const h = environment({throwEnded: true})
	h.rtc.joinCall('hangup', h.stream(), () => {})
	await h.flush()
	assert.doesNotThrow(() => h.rtc.hangupCall('hangup'))
	assert.ok(h.take('hangup'))
	assert.equal(h.errors.length, 1)
	assert.equal(h.peers[0].connectionState, 'closed')
	h.rtc.shutdown()
	await h.flush()
})

for (const supplied of [false, true]) {
	test('number fallback uses fresh live clones and releases source: supplied=' + supplied, async () => {
		const h = environment({connected: true}),
			phone = h.phone()
		const source = supplied ? h.stream() : undefined
		const result = phone.makeCall('to', ['first', 'second'], source && Promise.resolve(source))
		await h.flush()
		h.take('listen').cb('{}', 200)
		await h.flush()
		const first = h.take('call')
		first.cb('{}', 200)
		await h.flush()
		ended(h, first, 'failure')
		await h.flush()
		assert.equal(h.tracks[0].readyState, 'live', 'source survives first attempt')
		assert.equal(h.tracks[1].readyState, 'ended', 'first clone is released')
		const next = h.take('listen')
		const connid = new URL(next.url).searchParams.get('connection_id')
		h.emit({
			id: 'offer',
			type: 'webrtc_negotiation_offered',
			data: {webrtc_message: {connection_id: connid, offer: JSON.stringify({type: 'offer', sdp: 'test'})}},
		})
		await h.flush()
		assert.equal(h.peers[1].senders[0].track.readyState, 'live')
		next.cb('{}', 200)
		await h.flush()
		const second = h.take('call')
		assert.equal(new URL(second.url).searchParams.get('from_number'), 'second')
		second.cb('{}', 200)
		await h.flush()
		ended(h, second)
		assert.equal((await result).status, 'ended')
		await h.flush()
		assert.equal(h.micCalls(), supplied ? 0 : 1)
		assert.ok(h.tracks.every((track) => track.readyState === 'ended'))
	})
}

test('WebPhone isolates throwing and rejecting listeners', async () => {
	const h = environment(),
		phone = h.phone()
	let received = 0
	phone.onEvent(() => {
		throw Error('consumer')
	})
	phone.onEvent(async () => {
		throw Error('async consumer')
	})
	phone.onEvent(() => received++)
	h.emit({type: 'call_invited', data: {call_info: {call_id: 'invite'}}})
	await h.flush()
	assert.equal(received, 1)
	assert.equal(h.errors.length, 2)
})

test('hangup during permission prompt resolves immediately and stops late microphone', async () => {
	const h = environment()
	let resolveMic
	const result = h.rtc.makeCall(
		'to',
		'from',
		new Promise((r) => {
			resolveMic = r
		}),
		'cancel',
	)
	h.rtc.hangupCall('cancel')
	assert.equal((await result).hangup_code, 'cancel')
	const source = h.stream()
	resolveMic(source)
	await h.flush()
	assert.equal(h.peers.length, 0)
	assert.equal(source.getTracks()[0].readyState, 'ended')
	h.rtc.shutdown()
})

test('new operation supersedes an older unresolved microphone prompt for the same call', async () => {
	const h = environment({connected: true})
	let resolveMic
	const old = h.rtc.makeCall(
		'to',
		'from',
		new Promise((r) => {
			resolveMic = r
		}),
		'same',
	)
	let joined = false
	h.rtc.joinCall('same', h.stream(), (err) => {
		joined = !err
	})
	await h.flush()
	assert.equal((await old).error, 'replaced')
	h.take('listen').cb('{}', 200)
	await h.flush()
	const late = h.stream()
	resolveMic(late)
	await h.flush()
	assert.equal(joined, true)
	assert.equal(h.peers.length, 1)
	assert.equal(h.peers[0].connectionState, 'connected')
	assert.equal(late.getTracks()[0].readyState, 'ended')
	h.rtc.shutdown()
})

test('successful answer retains media after setup deadline and cleans up on end', async () => {
	const h = environment({connected: true})
	const result = h.rtc.answerCall('incoming', h.stream())
	await h.flush()
	h.take('listen').cb('{}', 200)
	await h.flush()
	const answer = h.take('answer')
	answer.cb('{"accepted":true}', 200)
	assert.equal((await result).body.accepted, true)
	await h.tick(180000)
	assert.equal(h.peers[0].connectionState, 'connected')
	ended(h, answer)
	assert.equal(h.peers[0].connectionState, 'closed')
	h.rtc.shutdown()
})

test('pinned-host failure falls back once and hangup uses the retained host', async () => {
	const h = environment({connected: true})
	const result = h.rtc.makeCall('to', 'from', Promise.resolve(h.stream()), 'pin')
	await h.flush()
	h.take('listen').cb('{"api_url":"https://node.subiz.com.vn/wc/"}', 200)
	await h.flush()
	const pinned = h.take('call')
	assert.equal(new URL(pinned.url).hostname, 'node.subiz.com.vn')
	pinned.cb('offline', -1)
	await h.flush()
	const fallback = h.take('call')
	assert.equal(new URL(fallback.url).hostname, 'callcenter.subiz.com.vn')
	fallback.cb('{"api_url":"https://node.subiz.com.vn/wc/"}', 200)
	await h.flush()
	h.rtc.hangupCall('pin')
	assert.equal((await result).hangup_code, 'cancel')
	assert.equal(new URL(h.take('hangup').url).hostname, 'node.subiz.com.vn')
	h.rtc.shutdown()
})

test('shutdown during local SDP creation prevents late finish request', async () => {
	const h = environment()
	h.rtc.joinCall('sdp', h.stream(), () => {})
	await h.flush()
	const listen = h.take('listen')
	let finishSDP
	h.peers[0].setLocalDescription = () =>
		new Promise((r) => {
			finishSDP = r
		})
	h.emit({
		id: 'offer',
		type: 'webrtc_negotiation_offered',
		data: {
			webrtc_message: {
				connection_id: new URL(listen.url).searchParams.get('connection_id'),
				offer: JSON.stringify({type: 'offer', sdp: 'test'}),
			},
		},
	})
	await h.flush()
	assert.equal(typeof finishSDP, 'function')
	h.rtc.shutdown()
	const count = h.requests.length
	finishSDP()
	await h.flush()
	assert.equal(h.requests.length, count)
	assert.equal(h.timerCount(), 0)
})

test('replacement during local SDP creation prevents old finish on the new session', async () => {
	const h = environment()
	h.rtc.joinCall('sdp', h.stream(), () => {})
	await h.flush()
	const old = h.take('listen')
	let finishSDP
	h.peers[0].setLocalDescription = () =>
		new Promise((r) => {
			finishSDP = r
		})
	h.emit({
		id: 'offer',
		type: 'webrtc_negotiation_offered',
		data: {
			webrtc_message: {
				connection_id: new URL(old.url).searchParams.get('connection_id'),
				offer: JSON.stringify({type: 'offer', sdp: 'test'}),
			},
		},
	})
	await h.flush()
	h.rtc.joinCall('sdp', h.stream(), () => {})
	await h.flush()
	const count = h.requests.length
	finishSDP()
	await h.flush()
	assert.equal(h.requests.length, count)
	assert.equal(h.peers[1].connectionState, 'new')
	h.rtc.shutdown()
})

test('WebPhone releases microphone resolving after a setup timeout', async () => {
	const h = environment(),
		phone = h.phone()
	let resolveMic
	const result = phone.makeCall(
		'to',
		['first'],
		new Promise((r) => {
			resolveMic = r
		}),
	)
	await h.tick(60000)
	assert.equal((await result).error, 'setup_timeout')
	resolveMic(h.stream())
	await h.flush()
	assert.ok(h.tracks.every((track) => track.readyState === 'ended'))
	assert.equal(h.peers.length, 0)
})

test('null microphone rejection returns a structured error and cleans state', async () => {
	const h = environment()
	const result = await h.rtc.makeCall('to', 'from', Promise.reject(null), 'rejected')
	assert.equal(result.error, 'setup_failed')
	assert.equal(h.rtc.matchCall('rejected').status, 'ended')
	h.rtc.shutdown()
})

test('WebPhone answer deadline includes microphone permission and stops the late stream', async () => {
	const h = environment(),
		phone = h.phone()
	let resolveMic
	h.env.navigator.mediaDevices.getUserMedia = () =>
		new Promise((r) => {
			resolveMic = r
		})
	const result = phone.answerWebCall('incoming')
	await h.tick(60000)
	assert.equal((await result).error, 'setup_timeout')
	const source = h.stream()
	resolveMic(source)
	await h.flush()
	assert.equal(source.getTracks()[0].readyState, 'ended')
	assert.equal(h.peers.length, 0)
})

test('default WebPhone hangup works while incoming microphone permission is pending', async () => {
	const h = environment(),
		phone = h.phone()
	let resolveMic
	h.env.navigator.mediaDevices.getUserMedia = () =>
		new Promise((r) => {
			resolveMic = r
		})
	const result = phone.answerWebCall('incoming')
	phone.hangupCall()
	assert.equal((await result).error, 'call_ended')
	assert.equal(new URL(h.take('hangup').url).searchParams.get('call_id'), 'incoming')
	const source = h.stream()
	resolveMic(source)
	await h.flush()
	assert.equal(source.getTracks()[0].readyState, 'ended')
})

test('listen callback fires once after ICE is ready, or once on timeout', async () => {
	for (const connected of [false, true]) {
		const h = environment({connected}),
			results = []
		h.rtc.listenCall('monitor', (err) => results.push(err))
		await h.flush()
		h.take('listen').cb('{}', 200)
		await h.tick(60000)
		assert.deepEqual(results, [connected ? undefined : 'setup_timeout'])
		h.rtc.shutdown()
		await h.flush()
		assert.equal(h.timerCount(), 0)
	}
})

test('new setup attempts after shutdown return shutdown and release supplied media', async () => {
	const h = environment()
	h.rtc.shutdown()
	const source = h.stream()
	assert.equal((await h.rtc.makeCall('to', 'from', Promise.resolve(source), 'late')).error, 'shutdown')
	assert.equal((await h.rtc.answerCall('late', Promise.resolve(source))).error, 'shutdown')
	let joined
	await h.rtc.joinCall('late', source, (err) => {
		joined = err
	})
	assert.equal(joined, 'shutdown')
	assert.equal(source.getTracks()[0].readyState, 'ended')
	assert.equal(h.peers.length, 0)
	assert.equal(h.requests.length, 0)
	assert.equal(h.timerCount(), 0)
})

for (const direction of ['inbound', 'outbound']) {
	test('uploads receiver quality on the owning connection and stops at hangup: ' + direction, async () => {
		const h = environment({connected: true})
		const result = direction === 'inbound'
			? h.rtc.answerCall('quality-call', h.stream())
			: h.rtc.makeCall('to', 'from', Promise.resolve(h.stream()), 'quality-call')
		await h.flush()
		h.peers[0].getStats = async () => {
			const sequence = Math.floor(h.env.Date.now() / 1000)
			return new Map([
				['in', {id: 'in', type: 'inbound-rtp', kind: 'audio', ssrc: 5, transportId: 'transport',
					timestamp: h.env.Date.now(), packetsLost: sequence, packetsReceived: 49 * sequence,
					packetsDiscarded: 2 * sequence, jitter: 0.012, jitterBufferDelay: 0.5 * sequence,
					jitterBufferEmittedCount: 50 * sequence, concealedSamples: 4 * sequence, totalSamplesReceived: 400 * sequence}],
				['transport', {selectedCandidatePairId: 'pair'}],
				['pair', {currentRoundTripTime: 0.04}],
			])
		}
		const listen = h.take('listen')
		listen.cb(JSON.stringify({api_url: 'https://home.subiz.com.vn/wc/'}), 200)
		await h.flush()
		h.take(direction === 'inbound' ? 'answer' : 'call').cb('{}', 200)
		await h.tick(3000)
		assert.equal(h.requests.filter((r) => new URL(r.url).pathname === '/wc/quality').length, 0)
		h.emit({type: 'call_joined', data: {call_info: {
			call_id: 'quality-call', status: 'active', direction, device_id: new URL(listen.url).searchParams.get('connection_id'),
		}}})
		await h.tick(1000)
		const first = h.take('quality')
		assert.equal(JSON.parse(first.body).kind, 'clock')
		first.cb('{}', 409)
		await h.tick(2000)
		const clock = h.take('quality')
		const local = h.env.Date.now()
		clock.cb(JSON.stringify({server_ms: local + 5000, connected_ms: local}), 200)
		await h.tick(2000)
		const req = h.take('quality')
		const url = new URL(req.url)
		assert.equal(url.origin + url.pathname, 'https://home.subiz.com.vn/wc/quality')
		assert.equal(url.searchParams.get('connection_id'), new URL(listen.url).searchParams.get('connection_id'))
		assert.equal(url.searchParams.get('call_id'), 'quality-call')
		assert.deepEqual(JSON.parse(req.body), {
			kind: 'sample', at_ms: local + 6500, interval_ms: 1000, clock_error_ms: 0,
			lost_packets: 1, received_packets: 49, loss_pct: 2, discarded: 2,
			concealed_samples: 4, total_samples: 400, concealed_pct: 1,
			jitter_ms: 12, buffer_ms: 10, media_rtt_ms: 40,
		})
		ended(h, listen)
		await result
		assert.equal(req.aborted, true)
		const count = h.requests.length
		req.cb('{}', 200)
		await h.tick(8000)
		assert.equal(h.requests.length, count)
		h.rtc.shutdown()
		assert.equal(h.timerCount(), 0)
	})
}

test('a new blind transfer can ring a previously declined call exactly once', async () => {
	const h = environment()
	const call = {call_id: 'customer', status: 'dialing', direction: 'inbound', from_number: '123'}
	h.emit({type: 'call_invited', created: 1, data: {call_info: {...call}}})
	h.rtc.hangupCall(call.call_id)
	assert.equal(h.rtc.matchCall(call.call_id).status, 'ended')
	const transfer = {type: 'call_invited', created: 3, data: {call_info: {...call, transfer_to: '2222'}}}
	h.emit(transfer)
	h.emit({type: 'call_ended', created: 2, data: {call_info: {...call, status: 'ended'}}})
	assert.equal(h.rtc.matchCall(call.call_id).status, 'dialing')
	h.rtc.hangupCall(call.call_id)
	h.emit(transfer)
	assert.equal(h.rtc.matchCall(call.call_id).status, 'ended')
})

function transferInvite(h, created) {
	h.emit({type: 'call_invited', created, data: {call_info: {
		call_id: 'customer', from_number: '123', status: 'dialing', transfer_to: '2222',
	}}})
}

test('a transfer invite retires the previous answer before its deadline', async () => {
	const h = environment({connected: true, setupTimeoutMs: 1000})
	h.emit({type: 'call_invited', created: 1, data: {call_info: {
		call_id: 'customer', from_number: '123', status: 'dialing',
	}}})
	const stream = h.stream()
	const result = h.rtc.answerCall('customer', stream)
	await h.flush()
	h.take('listen').cb('{}', 200)
	await h.flush()
	const answer = h.take('answer')
	transferInvite(h, 3)
	h.emit({type: 'call_ended', created: 2, data: {call_info: {call_id: 'customer', status: 'ended'}}})
	await h.tick(1000)
	assert.equal(h.rtc.matchCall('customer').status, 'dialing')
	assert.equal((await result).error, 'replaced')
	assert.equal(answer.aborted, true)
	assert.equal(h.peers[0].signalingState, 'closed')
	assert.equal(stream.getTracks()[0].readyState, 'ended')
	assert.ok(h.requests.every(req => new URL(req.url).pathname !== '/wc/hangup'))
	h.rtc.shutdown()
})

test('a transfer invite older than the joined event preserves the active answer', async () => {
	const h = environment({connected: true})
	const answer = h.rtc.answerCall('customer', h.stream())
	await h.flush()
	const listen = h.take('listen')
	listen.cb('{}', 200)
	await h.flush()
	h.take('answer').cb('{"accepted":true}', 200)
	await answer
	h.emit({type: 'call_joined', created: 3, data: {call_info: {
		call_id: 'customer', status: 'active', device_id: new URL(listen.url).searchParams.get('connection_id'),
	}}})
	transferInvite(h, 2)
	assert.equal(h.rtc.matchCall('customer').status, 'active')
	assert.equal((await h.rtc.answerCall('customer', h.stream())).body.accepted, true)
	assert.equal(h.peers.length, 1)
	assert.equal(h.peers[0].signalingState, 'stable')
	h.rtc.shutdown()
})

test('a transfer invite in the same batch as hangup preserves the outbound result', async () => {
	const h = environment({connected: true})
	const result = h.rtc.makeCall('to', 'from', Promise.resolve(h.stream()), 'customer')
	await h.flush()
	h.take('listen').cb('{}', 200)
	await h.flush()
	h.take('call').cb('{"call_id":"customer","status":"active","direction":"outbound"}', 200)
	await h.flush()
	h.rtc.hangupCall('customer')
	transferInvite(h, 3)
	const call = await result
	assert.equal(call.status, 'ended')
	assert.equal(call.hangup_code, 'cancel')
	assert.equal(call.direction, 'outbound')
	assert.equal(h.rtc.matchCall('customer').status, 'dialing')
	h.rtc.shutdown()
})

for (const ringing of [false, true]) {
	test('the first realtime transfer invite preserves an answer already in progress, ringing=' + ringing, async () => {
		const h = environment({connected: true})
		const result = h.rtc.answerCall('customer', h.stream())
		await h.flush()
		const listen = h.take('listen')
		if (ringing) h.emit({type: 'call_ringing', created: 4, data: {call_info: {
			call_id: 'customer', status: 'dialing', device_id: new URL(listen.url).searchParams.get('connection_id'),
		}}})
		transferInvite(h, 3)
		const duplicate = h.rtc.answerCall('customer', h.stream())
		await h.flush()
		assert.equal(h.peers.length, 1)
		listen.cb('{}', 200)
		await h.flush()
		h.take('answer').cb('{"accepted":true}', 200)
		for (const answer of await Promise.all([result, duplicate])) assert.equal(answer.body.accepted, true)
		h.rtc.shutdown()
	})
}

test('transfer resolves when A receives call_ended before the REFER response', async () => {
	const h = environment({connected: true})
	const joined = h.rtc.joinCall('customer', h.stream(), () => {})
	await h.flush()
	const listen = h.take('listen')
	listen.cb('{}', 200)
	await joined
	const result = h.rtc.transferCall('2222', 'customer')
	const refer = h.take('refer')
	ended(h, listen, 'transferred')
	refer.cb('{"transferred":true}', 200)
	assert.equal((await result).body.transferred, true)
	h.rtc.shutdown()
})

async function activePinnedCall(h) {
	const joined = h.rtc.joinCall('customer', h.stream(), () => {})
	await h.flush()
	const listen = h.take('listen')
	listen.cb('{"api_url":"https://node.subiz.com.vn/wc/"}', 200)
	await joined
	h.emit({type: 'call_joined', data: {call_info: {
		call_id: 'customer', status: 'active', device_id: new URL(listen.url).searchParams.get('connection_id'),
	}}})
}

for (const accepted of [true, false]) {
	test('duplicate WebPhone answers share microphone and signaling result, accepted=' + accepted, async () => {
		const h = environment({connected: true})
		const phone = h.phone()
		const first = phone.answerWebCall('incoming')
		const second = phone.answerWebCall('incoming')
		await h.flush()
		assert.equal(h.micCalls(), 1)
		h.take('listen').cb('{}', 200)
		await h.flush()
		const answer = h.take('answer')
		answer.cb(accepted ? '{"accepted":true}' : 'answer_failed', accepted ? 200 : 409)
		const results = await Promise.all([first, second])
		for (const result of results) {
			if (accepted) assert.equal(result.accepted, true)
			else assert.equal(result.error, 'answer_failed')
		}
		if (accepted) {
			assert.equal((await phone.answerWebCall('incoming')).accepted, true)
			assert.equal(h.micCalls(), 1)
		}
		phone.hangupCall('incoming')
		assert.ok(h.tracks.every(track => track.readyState === 'ended'))
	})
}

test('a duplicate low-level answer releases extra tracks and preserves shared tracks', async () => {
	const h = environment({connected: true})
	const owned = h.stream()
	const extra = h.stream()
	const first = h.rtc.answerCall('incoming', Promise.resolve(owned))
	const duplicate = h.rtc.answerCall('incoming', Promise.resolve({
		getTracks: () => [...owned.getTracks(), ...extra.getTracks()],
	}))
	await h.flush()
	h.take('listen').cb('{}', 200)
	await h.flush()
	h.take('answer').cb('{"accepted":true}', 200)
	for (const result of await Promise.all([first, duplicate])) assert.equal(result.body.accepted, true)
	assert.equal(extra.getTracks()[0].readyState, 'ended')
	assert.equal(owned.getTracks()[0].readyState, 'live')
	h.rtc.hangupCall('incoming')
	assert.equal(owned.getTracks()[0].readyState, 'ended')
	h.rtc.shutdown()
})

test('cleanup forgets an outbound call canceled before its HTTP response', async () => {
	const h = environment({connected: true})
	const result = h.rtc.makeCall('to', 'from', Promise.resolve(h.stream()), 'out')
	await h.flush()
	h.take('listen').cb('{}', 200)
	await h.flush()
	const request = h.take('call')
	h.rtc.hangupCall('out')
	request.cb('{"call_id":"out","status":"dialing"}', 200)
	assert.equal((await result).hangup_code, 'cancel')
	await h.tick(120000)
	assert.equal(h.rtc.matchCall('out'), undefined)
	await h.tick(120000)
	assert.equal(h.events.filter(ev => ev.type === 'call_ended').length, 1)
	h.rtc.shutdown()
})

test('a delayed dial snapshot preserves joined state and supplies missing metadata', async () => {
	const h = environment({connected: true})
	const result = h.rtc.makeCall('to', 'from', Promise.resolve(h.stream()), 'out')
	await h.flush()
	const listen = h.take('listen')
	listen.cb('{}', 200)
	await h.flush()
	const request = h.take('call')
	h.emit({type: 'call_joined', data: {call_info: {
		call_id: 'out', device_id: new URL(listen.url).searchParams.get('connection_id'), status: 'active', answered: 123,
	}}})
	request.cb('{"call_id":"out","status":"dialing","answered":0,"from_number":"from"}', 200)
	await h.flush()
	const call = h.rtc.matchCall('out')
	assert.equal(call.status, 'active')
	assert.equal(call.answered, 123)
	assert.equal(call.from_number, 'from')
	ended(h, request)
	assert.equal((await result).status, 'ended')
	h.rtc.shutdown()
})

test('receiver quality stays silent until the call is active', async () => {
	const h = environment()
	const requests = []
	let active = false
	const stop = require('./receiver-quality')(h.env, {}, (body, cb) => {
		requests.push({body, cb})
	}, () => active)
	await h.tick(5000)
	assert.equal(requests.length, 0)
	active = true
	await h.tick(1000)
	assert.equal(requests.length, 1)
	assert.deepEqual(requests[0].body, {kind: 'clock'})
	stop()
	h.rtc.shutdown()
})

test('receiver quality probes rarely while inactive and trusts the server once accepted', async () => {
	const h = environment()
	const requests = []
	const now = h.env.Date.now()
	const peer = {getStats: async () => new Map([['in', {
		id: 'in', type: 'inbound-rtp', kind: 'audio', ssrc: 1, timestamp: h.env.Date.now(), packetsReceived: h.env.Date.now() - now,
	}]])}
	const stop = require('./receiver-quality')(h.env, peer, (body, cb) => {
		requests.push({body, cb})
	}, () => false)
	await h.tick(15000)
	assert.equal(requests.length, 0)
	await h.tick(1000)
	assert.equal(requests.length, 1)
	requests[0].cb('{"error":"not_active"}', 409)
	await h.tick(14000)
	assert.equal(requests.length, 1)
	await h.tick(1000)
	assert.equal(requests.length, 2)
	const local = h.env.Date.now()
	requests[1].cb(JSON.stringify({server_ms: local, connected_ms: local - 60000}), 200)
	await h.tick(3000)
	assert.ok(requests.slice(2).some((r) => r.body.kind === 'sample'))
	stop()
	h.rtc.shutdown()
})

test('mute survives an answer that replaces a listen still in setup', async () => {
	const h = environment()
	h.rtc.listenCall('monitored', () => {})
	await h.flush()
	h.rtc.setCallMuted('monitored', true)
	const result = h.rtc.answerCall('monitored', h.stream())
	await h.flush()
	assert.equal(h.rtc.isCallMuted('monitored'), true)
	assert.equal(h.peers.at(-1).getSenders().every((s) => !s.track || s.track.enabled === false), true)
	h.rtc.shutdown()
	await result
})

test('receiver quality waits for a stalled transport without an abort handle', async () => {
	const h = environment()
	const requests = []
	const stop = require('./receiver-quality')(h.env, {}, (body, cb) => {
		requests.push({body, cb})
	})
	await h.tick(21000)
	assert.equal(requests.length, 1)
	requests[0].cb('', 500)
	await h.tick(2000)
	assert.equal(requests.length, 2)
	stop()
	requests[1].cb('', 500)
	await h.tick(5000)
	assert.equal(requests.length, 2)
	h.rtc.shutdown()
})

for (const reason of ['call_ended', 'shutdown', 'replaced']) {
	test('DTMF settles during ' + reason + ' without waiting for the transport', async () => {
		const h = environment({connected: true})
		await activePinnedCall(h)
		const first = h.rtc.sendDtmf('1', 'customer')
		const second = h.rtc.sendDtmf('2', 'customer')
		const pinned = h.take('dtmf')
		const pending = h.take('dtmf')
		pinned.cb('', -1)
		await h.flush()
		const fallback = h.take('dtmf')
		assert.equal(new URL(fallback.url).hostname, 'callcenter.subiz.com.vn')
		if (reason === 'shutdown') h.rtc.shutdown()
		if (reason === 'call_ended') h.rtc.hangupCall('customer')
		if (reason === 'replaced') h.rtc.joinCall('customer', h.stream(), () => {})
		for (const result of await Promise.all([first, second])) assert.equal(result.error, reason)
		assert.equal(fallback.aborted, true)
		assert.equal(pending.aborted, true)
		fallback.cb('{}', 200)
		pending.cb('', -1)
		assert.equal(h.requests.filter(r => new URL(r.url).pathname.endsWith('/dtmf')).length, 3)
		h.rtc.shutdown()
	})
}

test('a fresh transfer can be answered after a pre-muted invite ends', async () => {
	const h = environment({connected: true})
	const call = {call_id: 'customer', status: 'dialing', from_number: '123'}
	h.emit({type: 'call_invited', created: 1, data: {call_info: {...call}}})
	h.rtc.setCallMuted('customer', true)
	h.rtc.hangupCall('customer')
	assert.equal(h.rtc.debugState().sessions.customer, undefined)
	h.emit({type: 'call_invited', created: 2, data: {call_info: {...call, transfer_to: '2222'}}})
	const stream = h.stream()
	const result = h.rtc.answerCall('customer', stream)
	await h.flush()
	h.take('listen').cb('{}', 200)
	await h.flush()
	h.take('answer').cb('{"accepted":true}', 200)
	assert.equal((await result).body.accepted, true)
	assert.equal(stream.getAudioTracks()[0].enabled, true)
	h.rtc.shutdown()
})

for (const terminal of ['call_ended', 'call_invite_expired']) {
	test('transfer invite must be newer than ' + terminal, () => {
		const h = environment()
		const call = {call_id: 'customer', status: 'dialing', from_number: '123'}
		const invite = (created) => h.emit({type: 'call_invited', created, data: {call_info: {...call, transfer_to: '2222'}}})
		h.emit({type: 'call_invited', created: 1, data: {call_info: {...call}}})
		h.rtc.hangupCall('customer')
		const status = terminal === 'call_ended' ? 'ended' : 'answered'
		h.emit({type: terminal, created: 4, data: {call_info: {...call, status}}})
		const count = h.events.length
		invite(3)
		invite(4)
		assert.equal(h.events.length, count)
		assert.equal(h.rtc.matchCall('customer').status, 'ended')
		invite(5)
		assert.equal(h.events.length, count + 1)
		assert.equal(h.rtc.matchCall('customer').status, 'dialing')
		h.rtc.shutdown()
	})
}

for (const reinvited of [false, true]) {
	test('hangup fallback respects the original leg, reinvited=' + reinvited, async () => {
		const h = environment({connected: true})
		await activePinnedCall(h)
		const connId = h.rtc.debugState().sessions.customer.conn_id
		h.rtc.hangupCall('customer')
		const first = h.take('hangup')
		if (reinvited) {
			h.emit({type: 'call_invited', created: 3, data: {call_info: {
				call_id: 'customer', status: 'dialing', transfer_to: '2222', from_number: '123',
			}}})
		}
		first.cb('offline', -1)
		const hangups = h.requests.filter((req) => new URL(req.url).pathname === '/wc/hangup')
		assert.equal(hangups.length, reinvited ? 1 : 2)
		assert.ok(connId)
		for (const req of hangups) assert.equal(new URL(req.url).searchParams.get('connection_id'), connId)
		if (!reinvited) assert.equal(new URL(hangups[1].url).hostname, 'callcenter.subiz.com.vn')
		h.rtc.shutdown()
	})
}

for (const timeoutOn of ['pinned host', 'gateway']) {
	test('attended transfer deadline aborts the ' + timeoutOn + ' request and suppresses late retries', async () => {
		const h = environment({connected: true})
		await activePinnedCall(h)
		const result = h.rtc.attendedTransfer('customer', 'start', '2222')
		let pending = h.take('attended-transfer')
		await h.tick(19000)
		if (timeoutOn === 'gateway') {
			pending.cb('offline', -1)
			pending = h.take('attended-transfer')
			assert.equal(new URL(pending.url).hostname, 'callcenter.subiz.com.vn')
		}
		await h.tick(1000)
		assert.equal((await result).error, 'transfer_timeout')
		assert.equal(pending.aborted, true)
		const count = h.requests.length
		pending.cb('offline', -1)
		assert.equal(h.requests.length, count)
		h.rtc.shutdown()
		assert.equal(h.timerCount(), 0)
	})
}

function offered(h, listen, id = 'offer') {
	h.emit({
		id,
		type: 'webrtc_negotiation_offered',
		data: {
			webrtc_message: {
				connection_id: new URL(listen.url).searchParams.get('connection_id'),
				offer: JSON.stringify({type: 'offer', sdp: 'test'}),
			},
		},
	})
}

const endedEvents = (h) => h.events.filter((ev) => ev.type === 'call_ended')

test('outbound listen announces the destination and every parameter is encoded', async () => {
	const h = environment()
	const result = h.rtc.makeCall('+84 900&x=1', '0247 300#2077', Promise.resolve(h.stream()), 'call id&x=2')
	await h.flush()
	const listen = new URL(h.take('listen').url).searchParams
	assert.equal(listen.get('number'), '+84 900&x=1')
	assert.equal(listen.get('from_number'), '0247 300#2077')
	assert.equal(listen.get('call_id'), 'call id&x=2')
	assert.equal(listen.get('account_id'), 'ac-test')
	assert.equal(listen.get('x-access-token'), 'ac-test_ag-test_secret')
	assert.equal(listen.get('x'), null)
	h.rtc.hangupCall('call id&x=2')
	const hangup = new URL(h.take('hangup').url).searchParams
	assert.equal(hangup.get('call_id'), 'call id&x=2')
	assert.equal(hangup.get('connection_id'), null)
	assert.equal((await result).status, 'ended')
	h.rtc.shutdown()

	// Only a dial knows its destination. Answering and joining do not send one.
	const other = environment()
	other.rtc.answerCall('incoming', other.stream())
	await other.flush()
	assert.equal(new URL(other.take('listen').url).searchParams.has('number'), false)
	other.rtc.shutdown()
})

test('a rejected finish ends the setup at once and releases the server connection', async () => {
	const h = environment()
	const result = h.rtc.answerCall('fin', h.stream())
	await h.flush()
	const listen = h.take('listen')
	listen.cb('{}', 200)
	await h.flush()
	offered(h, listen)
	await h.flush()
	h.take('finish').cb('{"error":"boom"}', 500)
	assert.equal((await result).error, 'finish_failed')
	assert.deepEqual(endedEvents(h).map((ev) => ev.data.call_info.hangup_code), ['finish_failed'])
	assert.equal(h.peers[0].signalingState, 'closed')
	const hangup = new URL(h.take('hangup').url).searchParams
	assert.equal(hangup.get('call_id'), 'fin')
	assert.equal(hangup.get('connection_id'), new URL(listen.url).searchParams.get('connection_id'))
	h.rtc.shutdown()
	assert.equal(h.timerCount(), 0)
})

test('a failed negotiation ends the setup without waiting for the deadline', async () => {
	const h = environment()
	let outcome
	h.rtc.joinCall('neg', h.stream(), (err) => {
		outcome = err
	})
	await h.flush()
	const listen = h.take('listen')
	listen.cb('{}', 200)
	await h.flush()
	h.peers[0].setRemoteDescription = () => Promise.reject(Error('bad sdp'))
	offered(h, listen)
	await h.flush()
	assert.equal(outcome, 'negotiation_failed')
	assert.deepEqual(endedEvents(h).map((ev) => ev.data.call_info.hangup_code), ['negotiation_failed'])
	assert.equal(new URL(h.take('hangup').url).searchParams.get('call_id'), 'neg')
	h.rtc.shutdown()
	assert.equal(h.timerCount(), 0)
})

test('a failed renegotiation leaves an established call alone', async () => {
	const h = environment({connected: true})
	const result = h.rtc.makeCall('to', 'from', Promise.resolve(h.stream()), 'live')
	await h.flush()
	const listen = h.take('listen')
	listen.cb('{}', 200)
	await h.flush()
	h.take('call').cb('{}', 200)
	await h.flush()
	offered(h, listen)
	await h.flush()
	h.take('finish').cb('', 500)
	h.peers[0].setRemoteDescription = () => Promise.reject(Error('glare'))
	offered(h, listen, 'second')
	await h.tick(1000)
	assert.equal(endedEvents(h).length, 0)
	assert.equal(h.requests.some((r) => new URL(r.url).pathname === '/wc/hangup'), false)
	ended(h, listen)
	assert.equal((await result).status, 'ended')
	h.rtc.shutdown()
})

async function activeOutbound(h, callid) {
	const result = h.rtc.makeCall('to', 'from', Promise.resolve(h.stream()), callid)
	await h.flush()
	const listen = h.take('listen')
	listen.cb('{}', 200)
	await h.flush()
	h.take('call').cb('{}', 200)
	await h.flush()
	h.emit({type: 'call_joined', data: {call_info: {
		call_id: callid, status: 'active', direction: 'outbound', device_id: new URL(listen.url).searchParams.get('connection_id'),
	}}})
	// Wrapped so that awaiting the helper waits for the setup, not for the call to end.
	return {result}
}

test('a dead inbound path ends an active call after 90 seconds even while the microphone sends', async () => {
	const h = environment({connected: true})
	const {result} = await activeOutbound(h, 'rtp')
	let received = 0
	let receiving = true
	h.peers[0].getStats = async () => {
		if (receiving) received += 250
		return new Map([
			['in', {id: 'in', type: 'inbound-rtp', kind: 'audio', packetsReceived: received}],
			['out', {id: 'out', type: 'outbound-rtp', kind: 'audio', packetsSent: h.env.Date.now()}],
		])
	}
	await h.tick(200000)
	assert.equal(endedEvents(h).length, 0)
	receiving = false
	await h.tick(90000)
	assert.equal(endedEvents(h).length, 0)
	await h.tick(10000)
	assert.equal((await result).hangup_code, 'webrtc_rtp_timeout')
	h.rtc.shutdown()
})

test('a disconnected peer has the same 20-second recovery window as the server', async () => {
	const h = environment({connected: true})
	const {result} = await activeOutbound(h, 'drop')
	const peer = h.peers[0]
	peer.connectionState = peer.iceConnectionState = 'disconnected'
	peer.onconnectionstatechange()
	await h.tick(19000)
	peer.connectionState = peer.iceConnectionState = 'connected'
	peer.onconnectionstatechange()
	await h.tick(60000)
	assert.equal(endedEvents(h).length, 0)
	peer.connectionState = peer.iceConnectionState = 'disconnected'
	peer.onconnectionstatechange()
	await h.tick(19999)
	assert.equal(endedEvents(h).length, 0)
	await h.tick(1)
	assert.equal((await result).hangup_code, 'webrtc_disconnected_timeout')
	h.rtc.shutdown()
})

const hangupsOf = (h) => h.requests.filter((req) => new URL(req.url).pathname === '/wc/hangup')

for (const [name, body, code, error] of [
	['refused', '{"error":"unassigned_number"}\n', 400, 'unassigned_number'],
	['refused without a code', '<html>502 Bad Gateway</html>', 502, 'call_failed'],
	['lost', '', 0, 'call_failed'],
]) {
	test('a ' + name + ' dial reports an error code and releases the server connection', async () => {
		const h = environment({connected: true})
		const result = h.rtc.makeCall('0900', '0247', Promise.resolve(h.stream()), 'dial')
		await h.flush()
		const listen = h.take('listen')
		listen.cb('{}', 200)
		await h.flush()
		h.take('call').cb(body, code)
		assert.equal((await result).error, error)
		assert.deepEqual(endedEvents(h).map((ev) => ev.data.call_info.hangup_code), [error])
		// The server may already be ringing the customer for a connection that is now closed.
		const hangup = new URL(h.take('hangup').url).searchParams
		assert.equal(hangup.get('connection_id'), new URL(listen.url).searchParams.get('connection_id'))
		assert.equal(hangupsOf(h).length, 1)
		h.rtc.shutdown()
		assert.equal(hangupsOf(h).length, 1)
	})
}

test('a refused answer reports the server code; a refused listen releases nothing', async () => {
	const h = environment({connected: true})
	const answer = h.rtc.answerCall('busy', h.stream())
	await h.flush()
	h.take('listen').cb('{}', 200)
	await h.flush()
	h.take('answer').cb('{"error":"agent_busy"}', 409)
	assert.equal((await answer).error, 'agent_busy')
	assert.equal(hangupsOf(h).length, 1)
	h.rtc.shutdown()

	const refused = environment({connected: true})
	const dial = refused.rtc.makeCall('0900', '0247', Promise.resolve(refused.stream()), 'nolisten')
	await refused.flush()
	refused.take('listen').cb('{"error":"too_many_connections"}', 429)
	assert.equal((await dial).error, 'too_many_connections')
	assert.equal(hangupsOf(refused).length, 0)
	refused.rtc.shutdown()
})

test('a dead transport releases an answered call but never declines an unanswered one', async () => {
	const fail = (h) => {
		const peer = h.peers[0]
		peer.connectionState = peer.iceConnectionState = 'failed'
		peer.onconnectionstatechange()
	}
	const h = environment({connected: true})
	const answer = h.rtc.answerCall('live', h.stream())
	await h.flush()
	const listen = h.take('listen')
	listen.cb('{}', 200)
	await h.flush()
	h.take('answer').cb('{}', 200)
	assert.equal((await answer).error, undefined)
	fail(h)
	assert.deepEqual(endedEvents(h).map((ev) => ev.data.call_info.hangup_code), ['webrtc_transport_failed'])
	const hangup = new URL(h.take('hangup').url).searchParams
	assert.equal(hangup.get('call_id'), 'live')
	assert.equal(hangup.get('connection_id'), new URL(listen.url).searchParams.get('connection_id'))
	h.rtc.shutdown()
	assert.equal(hangupsOf(h).length, 1)

	// Hanging up an invitation that was never answered would stop it ringing on the agent's other devices.
	const ringing = environment({connected: true})
	ringing.rtc.joinCall('ringing', ringing.stream(), () => {})
	await ringing.flush()
	ringing.take('listen').cb('{}', 200)
	await ringing.flush()
	fail(ringing)
	assert.equal(endedEvents(ringing).length, 1)
	ringing.rtc.shutdown()
	assert.equal(hangupsOf(ringing).length, 0)
})

test('shutdown releases a live call and leaves a ringing invitation alone', async () => {
	const h = environment({connected: true})
	const {result} = await activeOutbound(h, 'leaving')
	h.rtc.shutdown()
	assert.equal((await result).error, 'shutdown')
	assert.equal(new URL(h.take('hangup').url).searchParams.get('call_id'), 'leaving')
	assert.equal(hangupsOf(h).length, 1)

	const ringing = environment()
	ringing.emit({type: 'call_invited', data: {call_info: {call_id: 'invite', direction: 'inbound', status: 'dialing'}}})
	ringing.rtc.shutdown()
	assert.equal(hangupsOf(ringing).length, 0)
})

test('the offer of a listen response is answered once, with or without its realtime copy', async () => {
	const h = environment()
	let offers = 0
	h.rtc.joinCall('direct', h.stream(), () => {})
	await h.flush()
	h.peers[0].setRemoteDescription = () => {
		offers++
		return Promise.resolve()
	}
	const listen = h.take('listen')
	listen.cb(JSON.stringify({ok: true, offer: {type: 'offer', sdp: 'test'}}), 200)
	await h.flush()
	assert.equal(offers, 1)
	const finish = new URL(h.take('finish').url).searchParams
	assert.equal(finish.get('connection_id'), new URL(listen.url).searchParams.get('connection_id'))
	offered(h, listen) // the same offer, published for older clients
	await h.flush()
	assert.equal(offers, 1)
	assert.equal(h.requests.filter((req) => new URL(req.url).pathname === '/wc/finish').length, 1)
	h.rtc.shutdown()

	// An older server answers listen without an offer and sends it over realtime only.
	const old = environment()
	old.rtc.joinCall('legacy', old.stream(), () => {})
	await old.flush()
	const legacy = old.take('listen')
	legacy.cb('{}', 200)
	await old.flush()
	assert.equal(old.requests.some((req) => new URL(req.url).pathname === '/wc/finish'), false)
	offered(old, legacy)
	await old.flush()
	assert.ok(old.take('finish'))
	old.rtc.shutdown()
})
