import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";

export default defineConfig({
  base: process.env.TASTE_PUBLIC_URL ? new URL(process.env.TASTE_PUBLIC_URL).pathname.replace(/\/?$/, "/") : "./",
  plugins: [react()],
  server: {
    host: "127.0.0.1",
    port: 5173,
    proxy: {
      "/api": "http://127.0.0.1:4178",
      "/media": "http://127.0.0.1:4178",
      "/html": "http://127.0.0.1:4178",
    },
  },
});
