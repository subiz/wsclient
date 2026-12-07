const {parseJSON, reportCallbackError} = require('./common.js')

// Per-second receiver statistics use the same clock and field names as /quality.
function delta(current, before, key) {
	if (!Number.isFinite(current[key]) || !Number.isFinite(before[key])) return
	const value = current[key] - before[key]
	if (value >= 0) return value
}

function ratio(value, total, scale) {
	if (Number.isFinite(value) && total > 0) return (value / total) * scale
}

function receiverSample(reports, current, before, at, clockError) {
	if (!before || before.id !== current.id || before.ssrc !== current.ssrc) return
	const interval = current.timestamp - before.timestamp
	if (!Number.isFinite(interval) || interval < 250 || interval > 1750) return
	const lost = delta(current, before, 'packetsLost')
	const received = delta(current, before, 'packetsReceived')
	const concealed = delta(current, before, 'concealedSamples')
	const total = delta(current, before, 'totalSamplesReceived')
	const transport = reports.get(current.transportId)
	const pair = transport && reports.get(transport.selectedCandidatePairId)
	return {
		kind: 'sample',
		at_ms: Math.round(at - interval / 2),
		interval_ms: interval,
		clock_error_ms: clockError,
		lost_packets: lost,
		received_packets: received,
		loss_pct: ratio(lost, lost + received, 100),
		discarded: delta(current, before, 'packetsDiscarded'),
		concealed_samples: concealed,
		total_samples: total,
		concealed_pct: ratio(concealed, total, 100),
		jitter_ms: Number.isFinite(current.jitter) ? 1000 * current.jitter : undefined,
		buffer_ms: ratio(delta(current, before, 'jitterBufferDelay'), delta(current, before, 'jitterBufferEmittedCount'), 1000),
		media_rtt_ms: pair && Number.isFinite(pair.currentRoundTripTime) ? 1000 * pair.currentRoundTripTime : undefined,
	}
}

// While the call is still ringing the server answers 409 not_active, and Chrome
// logs each reply as a console error. isActive (optional) reports the client's
// view of the call. While it is false, only a rare probe is sent, because a lost
// call_joined event or a monitoring leg must not silence quality for the whole
// call. The server's answer is authoritative: a 200 keeps uploads going.
const inactiveProbeMs = 15000

module.exports = function startReceiverQuality(env, peer, post, isActive) {
	let previous, clock, pending, probeAt
	let reading = false
	let stopped = false
	let accepted = false
	let retryAt = 0
	const now = () => env.Date.now()

	function cancelRequest() {
		const request = pending
		pending = undefined
		if (!request || !request.abort) return
		try {
			request.abort()
		} catch (err) {
			reportCallbackError(err)
		}
	}

	function send(body) {
		const request = {sent: now()}
		pending = request
		try {
			const handle = post(body, (reply, code) => {
				if (pending !== request || stopped) return
				pending = undefined
				const arrived = now()
				accepted = code === 200
				if (code !== 200) {
					clock = previous = undefined
					retryAt = arrived + (code === 404 || code === 405 ? 30000 : 2000)
					return
				}
				// Successful samples also return the server clock. Refresh without skipping a measurement.
				if (clock && arrived - clock.calibrated < 60000) return
				const data = typeof reply === 'string' ? parseJSON(reply) : reply
				if (data && Number.isFinite(data.server_ms) && Number.isFinite(data.connected_ms) && arrived >= request.sent) {
					clock = {
						offset: data.server_ms - (request.sent + arrived) / 2,
						error: (arrived - request.sent) / 2,
						start: data.connected_ms,
						calibrated: arrived,
					}
				}
			})
			if (typeof handle === 'function') request.abort = handle
			else if (typeof handle?.abort === 'function') request.abort = () => handle.abort()
		} catch (_) {
			pending = undefined
			retryAt = now() + 2000
		}
	}

	async function tick() {
		if (stopped || reading || now() < retryAt) return
		if (pending?.abort && now() - pending.sent >= 4000) cancelRequest()
		if (pending) return
		if (!isActive || accepted || isActive()) {
			probeAt = undefined
		} else {
			if (probeAt === undefined) probeAt = now() + inactiveProbeMs
			if (now() < probeAt) {
				clock = previous = undefined
				return
			}
			probeAt = now() + inactiveProbeMs
		}
		if (!clock) return send({kind: 'clock'})
		reading = true
		try {
			const stats = await peer.getStats()
			if (stopped) return
			let current
			stats.forEach(report => {
				if (report.type === 'inbound-rtp' && (report.kind || report.mediaType) === 'audio') current = report
			})
			const before = previous
			previous = current
			if (!current) return
			// RTCStats timestamps can be epoch milliseconds or relative to performance.timeOrigin.
			let end = current.timestamp
			if (end < 1e12) {
				const origin = env.performance && env.performance.timeOrigin
				end = Number.isFinite(origin) ? origin + end : now()
			}
			const sample = receiverSample(stats, current, before, end + clock.offset, clock.error)
			if (sample && sample.at_ms >= clock.start) send(sample)
		} catch (_) {
			previous = undefined
		} finally {
			reading = false
		}
	}

	const timer = env.setInterval(tick, 1000)
	return () => {
		stopped = true
		env.clearInterval(timer)
		cancelRequest()
	}
}
