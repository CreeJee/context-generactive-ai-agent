import { defineConfig } from "vite-plus";

export default defineConfig({
  run: {
    tasks: {
      build: {
        command: "node build-native-io.ts",
        // Only the crate decides the addon; cargo's own reads (target/, ~/.cargo) would make the
        // fingerprint huge and never match. A hit restores the addon without running cargo.
        cache: {
          input: ["src/**", "build.rs", "Cargo.toml", "Cargo.lock", "build-native-io.ts"],
          output: ["native-io.node"],
          env: ["CARGO"],
        },
      },
    },
  },
});
