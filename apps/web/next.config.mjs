const target =
  process.env.CONTROL_PLANE_BASE_URL || process.env.NEXT_PUBLIC_CONTROL_PLANE_BASE_URL || "http://localhost:8787";

/** @type {import('next').NextConfig} */
const nextConfig = {
  async rewrites() {
    return [
      {
        source: "/api/:path*",
        destination: `${target}/api/:path*`,
      },
      {
        source: "/auth/:path*",
        destination: `${target}/auth/:path*`,
      },
      {
        source: "/health",
        destination: `${target}/health`,
      },
    ];
  },
};

export default nextConfig;
