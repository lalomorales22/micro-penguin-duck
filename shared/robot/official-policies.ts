// The policy set a Microduck ships with, pinned.
//
// pollen-robotics/microduck-policies on the Hugging Face Hub, tag v12 — the
// revision the stock robot software names. scripts/prepare-assets.ts downloads
// these files and refuses any whose SHA-256 differs, so what runs in the
// simulator is byte-for-byte what runs on the robot.

export interface PinnedFile {
  file: string;
  sha256: string;
}

export const OFFICIAL_SET = {
  repo: "pollen-robotics/microduck-policies",
  revision: "v12",
  commit: "9a27b7ae49d1d1fadfaeb8e0a4a783514319d8dc",
  manifest: {
    file: "manifest.json",
    sha256: "13e036cd0bf5a66686552d3c45020fa493c4503c4a71760c9fbf61394dff573e",
  } satisfies PinnedFile,
  policies: [
    { file: "alpha_walking.onnx", sha256: "e36332d383997d51401897734cd3e79cf5038406feddb18b4d57ecfb141daa6c" },
    { file: "velstand.onnx", sha256: "ce894d30b3343036d499bfac1102bdaa58d59a21c1b58401ecb70fb6a2f63e0a" },
    { file: "alpha_stand.onnx", sha256: "1569268713e40deea795dd2922dba50d3621e15a872855408b6b1b125b1c094b" },
    { file: "roller.onnx", sha256: "7b581097a9bc4782a695fd7654edb0c565649ad593ae439563ddf4b2b2e8a8c7" },
    { file: "roller_stand_up.onnx", sha256: "ce894d30b3343036d499bfac1102bdaa58d59a21c1b58401ecb70fb6a2f63e0a" },
    { file: "alpha_sitstand.onnx", sha256: "a6f102d9fd655782ba85bfffe18175c34621da719cffcdd673be7982a06fc254" },
    { file: "alpha_ground_pick.onnx", sha256: "ffbf5109982ff999b0ba53afe86b9ae731bbec679d67fb7f8ab4c52152c88872" },
    { file: "roller_crouch.onnx", sha256: "a1a084be240469c76ac9d3fa44d4792f16d4b1da60398b3ecd3cfc5e2244d990" },
    { file: "ball_kick_left.onnx", sha256: "d6928284dccd3dd61e08bf2f760effa74309fbefd97b2b31afb2a60f526d196a" },
    { file: "ball_kick_right.onnx", sha256: "147a32c388c6b19111b3ac3b550a9a6dc8b8bf267118af4d8c3712522eedb5af" },
  ] satisfies PinnedFile[],
} as const;

/** Where the app serves the set from once prepare-assets has run. */
export const OFFICIAL_DIR = "policies/official";
