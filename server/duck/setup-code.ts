// A Microduck's setup code: the secret that lets a program talk to that one robot.
//
// It is written two ways. The robot's own form is `md1:<name>:<key>` (robotd-params/src/
// label.rs:41-66): the name is 1 to 128 letters, digits, dots, dashes or underscores and the key
// is 64 hexadecimal characters. The line on the label and in its QR code puts the 18-digit label
// serial in front: `<serial>:md1:<name>:<key>` (label.rs, `qr_line`; microduck-app/src-tauri/src/
// session.rs:65-100 reads it the same way).

export interface SetupCode {
  /** The robot's name, for example `duck-1a2b`. Both sides bind it into the handshake. */
  robotId: string;
  /** The 32-byte secret. Never log it. */
  key: Uint8Array;
  /** The 18-digit label serial, when the code was given with one. */
  serial?: string;
}

const TAG = "md1";
const SERIAL = /^[0-9]{18}$/;
const NAME = /^[A-Za-z0-9._-]{1,128}$/;
const EXAMPLE = "md1:duck-1a2b: followed by 64 letters and digits";

/**
 * Read a setup code as typed, pasted or scanned. Throws an Error whose message is a sentence
 * for the robot's owner; the message never repeats what was typed, because that is the secret.
 */
export function parseSetupCode(text: string): SetupCode {
  const code = text.trim();
  if (code === "") {
    throw new Error(`No setup code was entered. It is the long code that looks like ${EXAMPLE}.`);
  }
  if (/^[0-9]{6}$/.test(code)) {
    throw new Error(
      `That is a 6-digit PIN, not the setup code. The setup code is the long one that looks like ${EXAMPLE}.`,
    );
  }
  const parts = code.split(":");
  const tagAt = parts.indexOf(TAG);
  if (/\s/.test(code) && code.replace(/\s/g, "").split(":").includes(TAG)) {
    throw new Error(
      "The setup code has a space or a line break in the middle. Enter it as one unbroken line, with nothing left out.",
    );
  }
  if (tagAt < 0 || /\s/.test(code)) {
    throw new Error(`That is not a setup code. A setup code looks like ${EXAMPLE}.`);
  }
  if (tagAt > 1 || (tagAt === 1 && !SERIAL.test(parts[0]))) {
    throw new Error(
      "The setup code should start with md1: or with the 18-digit serial number from the label. Something else is in front of it.",
    );
  }
  const rest = parts.slice(tagAt + 1);
  if (rest.length !== 2) {
    throw new Error(
      "The setup code should have three parts separated by colons: md1, the duck's name, and a 64-character key. " +
        (rest.length < 2 ? "Part of it is missing." : "This one has too many parts."),
    );
  }

  const [robotId, hex] = rest;
  if (!NAME.test(robotId)) {
    throw new Error(
      "The duck's name in the setup code (the part after md1:) should be 1 to 128 letters, digits, dots, dashes or underscores.",
    );
  }
  if (hex.length !== 64) {
    throw new Error(
      `The key at the end of the setup code should be 64 characters long, and this one is ${hex.length}. ` +
        "Check that the whole code was copied.",
    );
  }
  if (!/^[0-9a-fA-F]{64}$/.test(hex)) {
    throw new Error(
      "The key at the end of the setup code should only have the digits 0 to 9 and the letters a to f. " +
        "Look for a mistyped character, such as the letter O in place of a zero.",
    );
  }

  const parsed: SetupCode = { robotId, key: Uint8Array.from(Buffer.from(hex, "hex")) };
  if (tagAt === 1) parsed.serial = parts[0];
  return parsed;
}

/** The code as text, key in lowercase, with the serial in front if there is one. */
export function formatSetupCode(code: SetupCode): string {
  if (!NAME.test(code.robotId)) throw new Error("A setup code needs the duck's name.");
  if (code.key.length !== 32) throw new Error("A setup code needs a 32-byte key.");
  if (code.serial !== undefined && !SERIAL.test(code.serial)) {
    throw new Error("The serial in a setup code is 18 digits.");
  }
  const bare = `${TAG}:${code.robotId}:${Buffer.from(code.key).toString("hex")}`;
  return code.serial === undefined ? bare : `${code.serial}:${bare}`;
}
