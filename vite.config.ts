import { defineConfig } from "vite";
import react from "@vitejs/plugin-react";
import { viteSingleFile } from "vite-plugin-singlefile";

// Builds one self-contained dist/index.html that can be opened by double-click.
export default defineConfig({
  base: "./",
  plugins: [react(), viteSingleFile()],
  test: { environment: "jsdom" },
});
