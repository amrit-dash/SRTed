import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
export default defineConfig({
  plugins: [react()],
  server: { fs: { allow: ["../.."] } }, // dev-only: editor demo reads a local SRT
  build: {
    target: "es2022",
    rollupOptions: {
      output: {
        manualChunks: (id) =>
          id.includes("node_modules/@firebase/firestore") || id.includes("node_modules/firebase/firestore") ? "firestore"
          : id.includes("node_modules/@firebase") || id.includes("node_modules/firebase") ? "firebase"
          : id.includes("node_modules/react") ? "react" : undefined,
      },
    },
  },
});
