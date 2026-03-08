/** @type {import('tailwindcss').Config} */
module.exports = {
  darkMode: ["class"],
  content: [
    "./app/**/*.{ts,tsx}",
    "./components/**/*.{ts,tsx}",
    "./lib/**/*.{ts,tsx}",
  ],
  theme: {
    extend: {
      colors: {
        border: "hsl(var(--border))",
        input: "hsl(var(--input))",
        ring: "hsl(var(--ring))",
        background: "hsl(var(--background))",
        foreground: "hsl(var(--foreground))",
        primary: {
          DEFAULT: "hsl(var(--primary))",
          foreground: "hsl(var(--primary-foreground))",
        },
        secondary: {
          DEFAULT: "hsl(var(--secondary))",
          foreground: "hsl(var(--secondary-foreground))",
        },
        muted: {
          DEFAULT: "hsl(var(--muted))",
          foreground: "hsl(var(--muted-foreground))",
        },
        accent: {
          DEFAULT: "hsl(var(--accent))",
          foreground: "hsl(var(--accent-foreground))",
        },
        destructive: {
          DEFAULT: "hsl(var(--destructive))",
          foreground: "hsl(var(--destructive-foreground))",
        },
        card: {
          DEFAULT: "hsl(var(--card))",
          foreground: "hsl(var(--card-foreground))",
        },
      },
      borderRadius: {
        lg: "var(--radius)",
        md: "calc(var(--radius) - 2px)",
        sm: "calc(var(--radius) - 4px)",
      },
      boxShadow: {
        panel: "0 18px 64px rgba(3, 7, 18, 0.55)",
      },
      keyframes: {
        pulseGlow: {
          "0%": {
            boxShadow: "0 0 0 1px rgba(79, 133, 255, 0.25), 0 0 8px rgba(79, 133, 255, 0.15)",
          },
          "50%": {
            boxShadow: "0 0 0 1px rgba(79, 133, 255, 0.45), 0 0 18px rgba(79, 133, 255, 0.35)",
          },
          "100%": {
            boxShadow: "0 0 0 1px rgba(79, 133, 255, 0.25), 0 0 8px rgba(79, 133, 255, 0.15)",
          },
        },
      },
      animation: {
        "pulse-glow": "pulseGlow 1.6s ease-in-out infinite",
      },
    },
  },
  plugins: [],
};
