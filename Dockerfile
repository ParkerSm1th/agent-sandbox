# Cursor Background Agent Development Environment
# This Dockerfile sets up a complete development environment for the Magical monorepo

FROM node:22.22.0-bookworm

# Avoid prompts during package installation
ENV DEBIAN_FRONTEND=noninteractive

RUN npm install -g npm@latest --no-audit --no-fund --no-progress

# Install system dependencies required for development
RUN apt-get update && apt-get install -y \
    # Basic utilities
    sudo \
    curl \
    wget \
    git \
    unzip \
    gnupg \
    ca-certificates \
    apt-transport-https \
    # Build tools (needed for native modules like canvas)
    python3 \
    python-is-python3 \
    make \
    g++ \
    build-essential \
    pkg-config \
    # Canvas dependencies
    libpixman-1-dev \
    libcairo2-dev \
    libpango1.0-dev \
    libjpeg-dev \
    libgif-dev \
    librsvg2-dev \
    # PostgreSQL client (for database operations)
    postgresql-client \
    # Redis tools
    redis-tools \
    && rm -rf /var/lib/apt/lists/*

# Install Doppler CLI for environment variable injection
RUN curl -sLf --retry 3 --tlsv1.2 --proto "=https" "https://packages.doppler.com/public/cli/gpg.DE2A7741A397C129.key" | gpg --dearmor -o /usr/share/keyrings/doppler-archive-keyring.gpg \
    && echo "deb [signed-by=/usr/share/keyrings/doppler-archive-keyring.gpg] https://packages.doppler.com/public/cli/deb/debian any-version main" | tee /etc/apt/sources.list.d/doppler-cli.list \
    && apt-get update \
    && apt-get install -y doppler \
    && rm -rf /var/lib/apt/lists/*

# Install 1Password CLI (needed for 1password tools used in the project)
RUN ARCH=$(dpkg --print-architecture) \
    && OP_VERSION="v$(curl https://app-updates.agilebits.com/check/1/0/CLI2/en/2.0.0/N -s | grep -Eo '[0-9]+\.[0-9]+\.[0-9]+')" \
    && curl -sSfo op.zip "https://cache.agilebits.com/dist/1P/op2/pkg/${OP_VERSION}/op_linux_${ARCH}_${OP_VERSION}.zip" \
    && unzip -od /usr/local/bin/ op.zip \
    && rm op.zip

# Install NVM (Node Version Manager)
ENV NVM_DIR=/usr/local/nvm
RUN mkdir -p $NVM_DIR \
    && curl -o- https://raw.githubusercontent.com/nvm-sh/nvm/v0.39.7/install.sh | bash \
    && . $NVM_DIR/nvm.sh \
    && nvm --version

# Create a non-root user for development (Cursor agents may run as non-root)
RUN useradd -m -s /bin/bash developer \
    && echo "developer ALL=(ALL) NOPASSWD:ALL" >> /etc/sudoers

# Set environment for development
ENV NODE_ENV=development
ENV TURBO_TELEMETRY_DISABLED=1
ENV CLOUD_AGENT=true

# Set working directory (Cursor mounts workspace here)
# WORKDIR /workspace

# Default command
CMD ["/bin/bash"]