// The duck's voice, for a simulated duck: each of the robot's five sounds is a
// small synthesized chirp, so the app makes a noise where the robot would.

let context: AudioContext | null = null;

/** Browsers only allow sound after a tap; call this from one. */
export function unlockAudio(): void {
  try {
    context ??= new AudioContext();
    if (context.state === "suspended") void context.resume();
  } catch {
    context = null;
  }
}

function chirp(at: number, from: number, to: number, seconds: number, gain = 0.16, type: OscillatorType = "triangle"): void {
  if (!context) return;
  const osc = context.createOscillator();
  const amp = context.createGain();
  osc.type = type;
  osc.frequency.setValueAtTime(from, at);
  osc.frequency.exponentialRampToValueAtTime(to, at + seconds);
  amp.gain.setValueAtTime(0.0001, at);
  amp.gain.exponentialRampToValueAtTime(gain, at + 0.015);
  amp.gain.exponentialRampToValueAtTime(0.0001, at + seconds);
  osc.connect(amp).connect(context.destination);
  osc.start(at);
  osc.stop(at + seconds + 0.02);
}

export function playSound(tag: string): void {
  if (!context || context.state !== "running") return;
  const t = context.currentTime + 0.01;
  switch (tag) {
    case "chirp":
      chirp(t, 1500, 2300, 0.09);
      break;
    case "greet":
      chirp(t, 900, 1400, 0.12);
      chirp(t + 0.14, 1300, 2000, 0.16);
      break;
    case "inquire":
      chirp(t, 800, 900, 0.12);
      chirp(t + 0.13, 900, 1900, 0.22);
      break;
    case "coo":
      chirp(t, 620, 480, 0.28, 0.2, "sine");
      chirp(t + 0.3, 560, 430, 0.34, 0.18, "sine");
      break;
    case "alarm":
      for (let i = 0; i < 3; i++) {
        chirp(t + i * 0.2, 1900, 1850, 0.09, 0.18, "square");
        chirp(t + i * 0.2 + 0.1, 1300, 1280, 0.08, 0.16, "square");
      }
      break;
  }
}
