/**
 * The glasses mic as a MediaStream, so voice.ts can put it on a WebRTC call like any
 * microphone.
 *
 * The Even app hands us the glasses mic as 16 kHz s16le mono PCM, about 20 chunks of
 * 1600 B (50 ms) a second, through the bridge. Each chunk becomes an AudioBuffer played
 * into a MediaStreamAudioDestinationNode at the time PcmClock says. The AudioBufferSourceNode
 * resamples 16 kHz to the context's own rate, so there is no worklet and no resampler of
 * ours to get wrong.
 */

export const PCM_RATE = 16_000;

/** s16le bytes → float samples in [-1, 1). An odd trailing byte is ignored. */
export function s16leToFloat32(bytes: Uint8Array): Float32Array<ArrayBuffer> {
	const n = bytes.length >> 1;
	const out = new Float32Array(n);
	const view = new DataView(bytes.buffer, bytes.byteOffset, n * 2);
	for (let i = 0; i < n; i++) out[i] = view.getInt16(i * 2, true) / 32768;
	return out;
}

/**
 * When to play each chunk, in AudioContext seconds.
 *
 * Chunks arrive with network-ish jitter from a Bluetooth link and a JS bridge, so playback
 * runs `lead` seconds behind arrival. Late (the queue ran dry): restart `lead` from now,
 * leaving a gap of silence. Early by more than `maxLead` (a burst after a stall, or the
 * glasses' clock running ahead of the phone's): drop the chunk, because in a live call
 * stale words cost more than lost ones — latency would otherwise only ever grow.
 */
export class PcmClock {
	private next = 0;
	private readonly lead: number;
	private readonly maxLead: number;
	constructor(lead = 0.12, maxLead = 0.6) {
		this.lead = lead;
		this.maxLead = maxLead;
	}

	/** start time for a chunk of `duration` s arriving at `now`, or null to drop it */
	schedule(now: number, duration: number): number | null {
		if (this.next < now + 0.01) this.next = now + this.lead;
		if (this.next > now + this.maxLead) return null;
		const at = this.next;
		this.next += duration;
		return at;
	}

	reset(): void {
		this.next = 0;
	}
}

/**
 * Speaker classification the Even app attaches to each frame (AudioSpeakerRole). Counted,
 * so a session shows whether it tells the wearer from the phone's loudspeaker; optionally
 * used to silence everything that is not the wearer (echo of super's own voice).
 */
export type SpeakerRole = "self" | "other" | "unknown";

/**
 * A track fed by writing audio frames to it ("breakout box", Chrome 94+). It needs no
 * AudioContext, so the uplink no longer hangs on the audio *output* clock: in a car on
 * 2026-12-17 the output stalled mid-reply (every AudioContext's currentTime froze while its
 * state still said "running"), every mic chunk was then dropped, and only leaving the plugin
 * brought the mic back.
 */
interface TrackWriter {
	track: MediaStreamTrack;
	write(samples: Int16Array, timestampUs: number): void;
	close(): void;
}

type GeneratorCtor = new (init: { kind: "audio" }) => MediaStreamTrack & { writable: WritableStream };
type AudioDataCtor = new (init: {
	format: "s16";
	sampleRate: number;
	numberOfChannels: number;
	numberOfFrames: number;
	timestamp: number;
	data: Int16Array;
}) => unknown;

export function generatorWriter(): TrackWriter | undefined {
	const g = globalThis as { MediaStreamTrackGenerator?: GeneratorCtor; AudioData?: AudioDataCtor };
	if (!g.MediaStreamTrackGenerator || !g.AudioData) return undefined;
	try {
		const track = new g.MediaStreamTrackGenerator({ kind: "audio" });
		const writer = track.writable.getWriter();
		const AudioData = g.AudioData;
		return {
			track,
			write(samples, timestampUs) {
				const frame = new AudioData({ format: "s16", sampleRate: PCM_RATE, numberOfChannels: 1, numberOfFrames: samples.length, timestamp: timestampUs, data: samples });
				void writer.write(frame).catch(() => {});
			},
			close() {
				void writer.close().catch(() => {});
				track.stop();
			},
		};
	} catch {
		return undefined;
	}
}

export class GlassesMic {
	private ctx: AudioContext | undefined;
	private dest: MediaStreamAudioDestinationNode | undefined;
	private gen: TrackWriter | undefined;
	/** microseconds of audio written to the generator so far, its frames' timestamps */
	private genUs = 0;
	private readonly clock = new PcmClock();
	frames = 0;
	dropped = 0;
	lastFrameAt = 0;
	readonly roles: Record<SpeakerRole, number> = { self: 0, other: 0, unknown: 0 };
	/** pass only frames the Even app thinks are the wearer's (see SpeakerRole) */
	selfOnly = false;
	/** which path the current dial uses, for diagnostics */
	mode: "generator" | "web audio" | "none" = "none";

	private readonly makeContext: () => AudioContext;
	private readonly makeGenerator: () => TrackWriter | undefined;
	constructor(makeContext: () => AudioContext = () => new AudioContext(), makeGenerator: () => TrackWriter | undefined = generatorWriter) {
		this.makeContext = makeContext;
		this.makeGenerator = makeGenerator;
	}

	/**
	 * A fresh stream for one dial. Nothing is reused from the previous dial: a stalled
	 * context carried over was why hanging up and calling again did not help.
	 */
	open(): MediaStream {
		this.close();
		this.clock.reset();
		this.gen = this.makeGenerator();
		if (this.gen) {
			this.mode = "generator";
			this.genUs = 0;
			return new MediaStream([this.gen.track]);
		}
		this.mode = "web audio";
		this.ctx = this.makeContext();
		void this.ctx.resume().catch(() => {});
		this.dest = this.ctx.createMediaStreamDestination();
		return this.dest.stream;
	}

	/** The context, for anything else that wants to play through it. */
	get context(): AudioContext | undefined {
		return this.ctx;
	}

	push(pcm: Uint8Array, role: SpeakerRole = "unknown"): void {
		this.frames++;
		this.lastFrameAt = Date.now();
		this.roles[role] = (this.roles[role] ?? 0) + 1;
		if (this.gen) {
			const n = pcm.length >> 1;
			if (n === 0) return;
			const samples = new Int16Array(n);
			if (!(this.selfOnly && role === "other")) {
				const view = new DataView(pcm.buffer, pcm.byteOffset, n * 2);
				for (let i = 0; i < n; i++) samples[i] = view.getInt16(i * 2, true);
			}
			this.gen.write(samples, this.genUs);
			this.genUs += Math.round((n / PCM_RATE) * 1e6);
			return;
		}
		const ctx = this.ctx;
		const dest = this.dest;
		if (!ctx || !dest || dest.stream.getAudioTracks()[0]?.readyState !== "live") return;
		// an interrupted context (another app took the audio) stops its clock: nothing would play
		if (ctx.state === "suspended") void ctx.resume().catch(() => {});
		const samples = s16leToFloat32(pcm);
		if (samples.length === 0) return;
		if (this.selfOnly && role === "other") samples.fill(0);
		const at = this.clock.schedule(ctx.currentTime, samples.length / PCM_RATE);
		if (at === null) {
			this.dropped++;
			return;
		}
		const buf = ctx.createBuffer(1, samples.length, PCM_RATE);
		buf.copyToChannel(samples, 0);
		const src = ctx.createBufferSource();
		src.buffer = buf;
		src.connect(dest);
		src.start(at);
	}

	close(): void {
		this.gen?.close();
		this.gen = undefined;
		for (const t of this.dest?.stream.getTracks() ?? []) t.stop();
		this.dest?.disconnect();
		this.dest = undefined;
		void this.ctx?.close().catch(() => {});
		this.ctx = undefined;
		this.mode = "none";
	}
}
