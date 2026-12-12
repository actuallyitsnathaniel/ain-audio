import { defineConfig, loadEnv, UserConfig } from "vite";
import react from "@vitejs/plugin-react";
import { ViteImageOptimizer } from "vite-plugin-image-optimizer";

// https://vitejs.dev/config/
export default defineConfig(({ mode }) => {
  const env = loadEnv(mode, process.cwd(), "");
  return {
    base: "",
    define: {
      "process.env.VERCEL_BRANCH_URL": JSON.stringify(env.VERCEL_BRANCH_URL),
    },
    plugins: [
      react(),
      ViteImageOptimizer({
        test: /\.(jpe?g|png|gif|tiff|webp|svg|avif)$/i,
        exclude: undefined,
        include: undefined,
        includePublic: true,
        logStats: true,
        ansiColors: true,
        svg: {
          multipass: true,
          plugins: [
            {
              name: "preset-default",
            },
            "sortAttrs",
            {
              name: "addAttributesToSVGElement",
              params: {
                attributes: [{ xmlns: "http://www.w3.org/2000/svg" }],
              },
            },
          ],
        },
        png: {
          // https://sharp.pixelplumbing.com/api-output#png
          quality: 66,
        },
        jpeg: {
          // https://sharp.pixelplumbing.com/api-output#jpeg
          quality: 66,
        },
        jpg: {
          // https://sharp.pixelplumbing.com/api-output#jpeg
          quality: 66,
        },
        tiff: {
          // https://sharp.pixelplumbing.com/api-output#tiff
          quality: 66,
        },
        // gif does not support lossless compression
        // https://sharp.pixelplumbing.com/api-output#gif
        gif: {},
        webp: {
          // https://sharp.pixelplumbing.com/api-output#webp
          lossless: false,
          quality: 80,
        },
        avif: {
          // https://sharp.pixelplumbing.com/api-output#avif
          lossless: false,
          quality: 75,
        },
      }),
    ],
    build: {
      outDir: "./build",
      // AudioWorklet processors (and, later, .wasm) always ship as real hashed files, never
      // data: URLs — cacheable, CSP/COEP-friendly, and the same shape in dev and prod.
      // undefined → Vite's default 4 KB rule for everything else.
      assetsInlineLimit: (file) => (/[\\/]worklets[\\/]|\.wasm$/.test(file) ? false : undefined),
    },
    server: {
      open: true,
      port: 3000,
      // AudioWorklet addModule caches aggressively; never store processor sources in dev.
      headers: {
        "Cache-Control": "no-store",
      },
    },
  } satisfies UserConfig;
});
