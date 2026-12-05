import tailwindcss from "@tailwindcss/vite";
import react from "@vitejs/plugin-react";
import { visualizer } from "rollup-plugin-visualizer";
import { compression } from "vite-plugin-compression2";
import { ViteImageOptimizer } from "vite-plugin-image-optimizer";
import { VitePWA } from "vite-plugin-pwa";
import path from "path";
import { defineConfig, loadEnv, createLogger } from "vite";

export default defineConfig(({ command, mode }) => {
  // Load environment variables
  const env = loadEnv(mode, process.cwd(), "");
  const isProduction = mode === "production";
  const isDevelopment = mode === "development";
  const enableAnalyzer = env.VITE_ENABLE_BUNDLE_ANALYZER === "true";

  return {
    // ============================================
    // Plugins
    // ============================================
    plugins: [
      // React plugin with optimized settings
      react({
        // Use automatic JSX runtime
        jsxRuntime: "automatic",
      }),

      // Tailwind CSS
      tailwindcss(),

      // Image optimization
      ViteImageOptimizer({
        include: /\.(jpe?g|png|webp|gif)$/i,
        test: /\.(jpe?g|png|webp|gif)$/i,
        exclude: "node_modules/**",
        logStats: isDevelopment,
        ansiColors: true,
        png: {
          quality: 80,
        },
        jpeg: {
          quality: 80,
        },
        webp: {
          lossless: true,
        },
      }),

      // Gzip and Brotli compression
      compression({
        algorithms: ["gzip"],
        threshold: 1024,
        deleteOriginalAssets: false,
        skipIfLargerOrEqual: true,
      }),

      compression({
        algorithms: ["brotliCompress"],
        threshold: 1024,
        deleteOriginalAssets: false,
        skipIfLargerOrEqual: true,
      }),

      // PWA support
      VitePWA({
        registerType: "autoUpdate",
        includeAssets: ["favicon.ico", "favicon.svg", "apple-touch-icon.png"],
        manifest: {
          name: "VoTex - Digital Voting Platform",
          short_name: "VoTex",
          description: "Secure Digital Democracy Platform",
          theme_color: "#0f172a",
          background_color: "#ffffff",
          display: "standalone",
          orientation: "portrait-primary",
          start_url: "/",
          scope: "/",
          icons: [
            {
              src: "/icons/icon-192x192.png",
              sizes: "192x192",
              type: "image/png",
            },
            {
              src: "/icons/icon-512x512.png",
              sizes: "512x512",
              type: "image/png",
            },
            {
              src: "/icons/icon-512x512.png",
              sizes: "512x512",
              type: "image/png",
              purpose: "any maskable",
            },
          ],
        },
        workbox: {
          skipWaiting: true,
          clientsClaim: true,
          maximumFileSizeToCacheInBytes: 2 * 1024 * 1024,
          // Precache ONLY the lightweight core shell + auth entry pages (never heavy lazy chunks!)
          globPatterns: [
            "index.html",
            "manifest.webmanifest",
            "favicon.{ico,png,svg}",
            "apple-touch-icon.png",
            "icons/*.png",
            "assets/css/*.css",
            "assets/js/index.*.js",
            "assets/js/vendor-react.*.js",
            "assets/js/vendor-icons.*.js",
            "assets/js/LoginPage.*.js",
            "assets/js/RegisterPage.*.js",
            "assets/js/PublicLanding.*.js",
          ],
          globIgnores: ["**/*.map", "**/*.gz", "**/*.br", "**/models/**"],
          navigateFallbackDenylist: [/^\/api/],
          runtimeCaching: [
            {
              urlPattern: /^\/api\/.*$/i,
              handler: "NetworkOnly",
            },
            {
              // Content-hashed lazy JS chunks are cached on demand when navigated to
              urlPattern: /\/assets\/js\/.*\.js$/i,
              handler: "CacheFirst",
              options: {
                cacheName: "lazy-js-chunks-cache",
                expiration: {
                  maxEntries: 60,
                  maxAgeSeconds: 60 * 60 * 24 * 30, // 30 days
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /^\/models\/.*$/i,
              handler: "CacheFirst",
              options: {
                cacheName: "biometric-models-cache",
                expiration: {
                  maxEntries: 20,
                  maxAgeSeconds: 60 * 60 * 24 * 30, // 30 days
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.googleapis\.com\/.*/i,
              handler: "StaleWhileRevalidate",
              options: {
                cacheName: "google-fonts-stylesheets",
              },
            },
            {
              urlPattern: /^https:\/\/fonts\.gstatic\.com\/.*/i,
              handler: "CacheFirst",
              options: {
                cacheName: "google-fonts-webfonts",
                expiration: {
                  maxEntries: 30,
                  maxAgeSeconds: 60 * 60 * 24 * 365, // 1 year
                },
                cacheableResponse: {
                  statuses: [0, 200],
                },
              },
            },
            {
              urlPattern: /\.(?:png|jpg|jpeg|svg|gif|webp)$/,
              handler: "CacheFirst",
              options: {
                cacheName: "images-cache",
                expiration: {
                  maxEntries: 50,
                  maxAgeSeconds: 60 * 60 * 24 * 30, // 30 days
                },
              },
            },
          ],
        },
      }),

      // Bundle analyzer (only when enabled)
      enableAnalyzer &&
        visualizer({
          open: true,
          filename: "dist/stats.html",
          gzipSize: true,
          brotliSize: true,
          template: "treemap",
        }),
    ].filter(Boolean),

    // ============================================
    // Path Resolution
    // ============================================
    resolve: {
      alias: {
        "@": path.resolve(__dirname, "./src"),
        "@components": path.resolve(__dirname, "./src/components"),
        "@pages": path.resolve(__dirname, "./src/pages"),
        "@services": path.resolve(__dirname, "./src/services"),
        "@hooks": path.resolve(__dirname, "./src/hooks"),
        "@utils": path.resolve(__dirname, "./src/utils"),
        "@types": path.resolve(__dirname, "./src/types"),
        "@db": path.resolve(__dirname, "./src/db"),
      },

      // File extensions to resolve
      extensions: [".tsx", ".ts", ".jsx", ".js", ".mjs", ".json", ".css"],
    },

    // ============================================
    // Build Configuration
    // ============================================
    build: {
      // Output directory
      outDir: "dist",

      // Enable/disable source maps
      sourcemap: isDevelopment ? "inline" : "hidden",

      // Minification options
      minify: isProduction ? "terser" : false,

      // Terser options for production
      terserOptions: isProduction
        ? {
            compress: {
              drop_console: true,
              drop_debugger: true,
              pure_funcs: ["console.log", "console.info", "console.debug"],
              passes: 2,
            },
            mangle: {
              safari10: true,
            },
            format: {
              comments: false,
            },
          }
        : undefined,

      // CSS handling
      cssMinify: isProduction ? "lightningcss" : false,
      cssCodeSplit: true,

      // Target browsers
      target: "es2020",

      // Module preloading: never eagerly preload heavy optional/biometric/admin/chart bundles
      modulePreload: {
        polyfill: true,
        resolveDependencies: (_filename, deps) => {
          return deps.filter(
            (dep) =>
              !/tensorflow|face-api|FaceVerification|BiometricScanner|vendor-charts|vendor-zxcvbn|vendor-nepali-date|vendor-motion|vendor-socket|Admin/i.test(
                dep,
              ),
          );
        },
      },

      // Chunk size warning
      chunkSizeWarningLimit: 1000,

      // Rollup options
      rollupOptions: {
        output: {
          // Manual chunk splitting: isolate ONLY heavy leaf vendor dependencies.
          // App pages/components split cleanly via React.lazy without circular hoisting into entry.
          manualChunks: (id) => {
            const normalizedId = id.replace(/\\/g, "/");
            if (normalizedId.includes("node_modules")) {
              // Core React runtime
              if (
                normalizedId.includes("/node_modules/react/") ||
                normalizedId.includes("/node_modules/react-dom/") ||
                normalizedId.includes("/node_modules/scheduler/")
              ) {
                return "vendor-react";
              }

              // Tree-shaken SVG icon primitives (avoids dozens of tiny 0.2 KB icon requests)
              if (normalizedId.includes("/node_modules/lucide-react/")) {
                return "vendor-icons";
              }

              // Face-API kept separate from TensorFlow FaceMesh so face verification
              // doesn't download unused landmark-detection bundles
              if (normalizedId.includes("@vladmandic/face-api")) {
                return "vendor-face-api";
              }

              // TensorFlow.js & FaceMesh (loaded strictly on-demand inside BiometricScanner)
              if (
                normalizedId.includes("@tensorflow/") ||
                normalizedId.includes("@tensorflow-models/")
              ) {
                return "vendor-tensorflow";
              }

              // Password strength dictionary (~820 KB) — lazy-loaded on password input
              if (normalizedId.includes("/node_modules/zxcvbn/")) {
                return "vendor-zxcvbn";
              }

              // Nepali BS/AD calendar converter — lazy-loaded when BS calendar is used
              if (normalizedId.includes("/node_modules/nepali-date-converter/")) {
                return "vendor-nepali-date";
              }

              // Animation library — isolated from auth/landing critical path
              if (
                normalizedId.includes("/node_modules/motion/") ||
                normalizedId.includes("/node_modules/framer-motion/")
              ) {
                return "vendor-motion";
              }

              // Real-time WebSocket client — only loaded for authenticated admin sync
              if (
                normalizedId.includes("/node_modules/socket.io-client/") ||
                normalizedId.includes("/node_modules/engine.io-client/")
              ) {
                return "vendor-socket";
              }

              // Chart/visualization libraries — only loaded on Results/Analytics views
              if (
                normalizedId.includes("/node_modules/recharts/") ||
                normalizedId.includes("/node_modules/d3-") ||
                normalizedId.includes("/node_modules/victory-vendor/")
              ) {
                return "vendor-charts";
              }

              // Schema validation
              if (normalizedId.includes("/node_modules/zod/")) {
                return "vendor-forms";
              }
            }
          },

          // Chunk naming
          chunkFileNames: isProduction
            ? "assets/js/[name].[hash:10].js"
            : "assets/js/[name].js",
          entryFileNames: isProduction
            ? "assets/js/[name].[hash:10].js"
            : "assets/js/[name].js",
          assetFileNames: (assetInfo) => {
            const info = assetInfo.name?.split(".") || [];
            const ext = info[info.length - 1];

            if (/\.(png|jpe?g|gif|svg|webp|ico)$/i.test(assetInfo.name || "")) {
              return `assets/images/[name].[hash:10].[ext]`;
            }
            if (/\.(woff2?|eot|ttf|otf)$/i.test(assetInfo.name || "")) {
              return `assets/fonts/[name].[hash:10].[ext]`;
            }
            if (/\.css$/i.test(assetInfo.name || "")) {
              return `assets/css/[name].[hash:10].[ext]`;
            }

            return `assets/[name].[hash:10].[ext]`;
          },
        },

        // External dependencies (keep as external)
        external: [],
      },

      // Asset inlining threshold
      assetsInlineLimit: 4096, // 4KB
    },

    // ============================================
    // CSS Configuration
    // ============================================
    css: {
      // CSS modules
      modules: {
        localsConvention: "camelCaseOnly",
        scopeBehaviour: "local",
        generateScopedName: isProduction
          ? "[hash:base64:8]"
          : "[name]__[local]__[hash:base64:5]",
      },

      // Preprocessor options
      preprocessorOptions: {
        scss: {
          additionalData: `@import "@styles/variables";`,
        },
      },

      // Dev sourcemap
      devSourcemap: isDevelopment,
    },

    // ============================================
    // Development Server
    // ============================================
    server: {
      // Port
      port: parseInt(env.VITE_PORT || env.PORT || "3000"),

      // Strict port
      strictPort: false,

      // Auto-open browser
      open: env.VITE_OPEN_BROWSER === "true",

      // HMR
      hmr:
        env.VITE_DISABLE_HMR === "true"
          ? false
          : {
              overlay: true,
              ...(env.VITE_HMR_PROTOCOL
                ? { protocol: env.VITE_HMR_PROTOCOL as "ws" | "wss" }
                : {}),
              ...(env.VITE_HMR_HOST ? { host: env.VITE_HMR_HOST } : {}),
              ...(env.VITE_HMR_PORT
                ? { port: parseInt(env.VITE_HMR_PORT, 10) }
                : {}),
              ...(env.VITE_HMR_CLIENT_PORT
                ? { clientPort: parseInt(env.VITE_HMR_CLIENT_PORT, 10) }
                : {}),
            },
      watch: {
        ignored: [
          "**/node_modules/**",
          "**/.vs/**",
          "**/.git/**",
          "**/src/db/data/**",
          "**/dist/**",
          "**/*.json",
          "**/*.md",
        ],
        usePolling: env.VITE_USE_POLLING === "true",
        interval: 1000,
      },

      // Proxy configuration
      proxy: {
        "/api": {
          target:
            env.VITE_API_URL ||
            env.VITE_API_BASE_URL ||
            "http://localhost:3000",
          changeOrigin: true,
          secure: false,
          configure: (proxy) => {
            proxy.on("error", (err) => {
              console.log("Proxy error:", err);
            });
            proxy.on("proxyReq", (proxyReq, req) => {
              console.log("Proxying:", req.method, req.url);
            });
          },
        },
        "/socket.io": {
          target: env.VITE_WS_URL || "ws://localhost:3000",
          ws: true,
        },
      },

      // CORS
      cors: {
        origin: env.VITE_CORS_ORIGIN?.split(",") || ["http://localhost:5173"],
        methods: ["GET", "POST", "PUT", "DELETE", "PATCH"],
        credentials: true,
      },

      // Headers
      headers: {
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "X-XSS-Protection": "1; mode=block",
        "Referrer-Policy": "strict-origin-when-cross-origin",
        "Permissions-Policy": "camera=(self), microphone=()",
      },
    },

    // ============================================
    // Preview Server (for production builds)
    // ============================================
    preview: {
      port: parseInt(env.VITE_PREVIEW_PORT || "4173"),
      strictPort: true,
      headers: {
        "X-Content-Type-Options": "nosniff",
        "X-Frame-Options": "DENY",
        "Strict-Transport-Security": "max-age=31536000; includeSubDomains",
        "Content-Security-Policy":
          "default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval' https://cdn.jsdelivr.net; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com https://cdn.jsdelivr.net; font-src 'self' https://fonts.googleapis.com https://fonts.gstatic.com data:; img-src 'self' data: blob: https:; connect-src 'self' https://fonts.googleapis.com https://fonts.gstatic.com https://cdn.jsdelivr.net wss: ws: https:;",
      },
    },

    // ============================================
    // Environment Variables
    // ============================================
    envPrefix: "VITE_",

    // Define global constants
    define: {
      __APP_VERSION__: JSON.stringify(env.VITE_APP_VERSION || "1.0.0"),
      __BUILD_DATE__: JSON.stringify(new Date().toISOString()),
      __API_URL__: JSON.stringify(env.VITE_API_URL || "/api"),
      __ENABLE_ANALYTICS__: JSON.stringify(
        env.VITE_ENABLE_ANALYTICS === "true",
      ),
    },

    // ============================================
    // ESBuild Options
    // ============================================
    esbuild: {
      // Drop console in production
      drop: isProduction ? ["console", "debugger"] : [],

      // Keep names for debugging in development
      keepNames: isDevelopment,

      // JSX configuration
      jsx: "automatic",
      jsxImportSource: "react",
    },

    // ============================================
    // Optimization
    // ============================================
    optimizeDeps: {
      // Pre-bundle only minimal core runtime dependencies so dev startup and
      // Login/Register do not eagerly optimize TensorFlow or face models
      include: ["react", "react-dom"],

      // Exclude server-only TensorFlow bindings from browser optimization
      exclude: ["@tensorflow/tfjs-node"],

      // ESBuild options for dependency optimization
      esbuildOptions: {
        target: "es2020",
        supported: {
          bigint: true,
        },
      },
    },

    // ============================================
    // Worker Configuration
    // ============================================
    worker: {
      format: "es",
      plugins: () => [react()],
    },



    // ============================================
    // Log Level
    // ============================================
    logLevel: isProduction ? "warn" : "info",

    // Clear screen on rebuild
    clearScreen: isDevelopment,

    // Custom logger
    customLogger: createLogger(isProduction ? "warn" : "info", {
      prefix: "[VoTEx]",
    }),
  };
});
