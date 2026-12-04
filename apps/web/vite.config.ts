import tailwind from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { defineConfig } from "vite";

export default defineConfig({
  plugins: [react(), tailwind()],
  server: {
    host: "127.0.0.1",
    strictPort: true,
    proxy: { "/api": `http://127.0.0.1:${process.env.ENTRO_API_PORT ?? 3001}` },
  },
});
