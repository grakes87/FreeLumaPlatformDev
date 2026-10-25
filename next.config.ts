import type { NextConfig } from "next";

const nextConfig: NextConfig = {
  // reactCompiler disabled — causes infinite Fast Refresh rebuild loop with Turbopack HMR
  // reactCompiler: true,
  serverExternalPackages: ['sequelize', 'mysql2', 'sharp', 'bcryptjs'],
  // Disable server-side minification so Sequelize model class names are preserved
  // (minification renames classes, breaking literal SQL that references model aliases)
  webpack: (config, { isServer }) => {
    if (isServer) {
      config.optimization = {
        ...config.optimization,
        minimize: false,
      };
    }
    return config;
  },
  async headers() {
    return [
      {
        source: '/(.*)',
        headers: [
          {
            key: 'Cross-Origin-Opener-Policy',
            value: 'same-origin-allow-popups',
          },
          // Keep the whole site out of search engines (pre-launch). Applies to
          // every response, including non-HTML. Google honours X-Robots-Tag the
          // same as the <meta robots> tag but it also covers assets/API routes.
          {
            key: 'X-Robots-Tag',
            value: 'noindex, nofollow',
          },
        ],
      },
    ];
  },
  images: {
    remotePatterns: [
      {
        protocol: 'https',
        hostname: '**.backblazeb2.com',
      },
      {
        protocol: 'https',
        hostname: 'cdn.freeluma.app',
      },
    ],
  },
};

export default nextConfig;
