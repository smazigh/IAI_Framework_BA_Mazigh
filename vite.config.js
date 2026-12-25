import { defineConfig } from "vite";
import vue from "@vitejs/plugin-vue2";

export default defineConfig({
  plugins: [vue()],
  css: {
    preprocessorOptions: {
      // Bootstrap 4 still uses the old Sass syntax; its warnings are not ours.
      scss: { quietDeps: true, silenceDeprecations: ["import"] }
    }
  }
});
