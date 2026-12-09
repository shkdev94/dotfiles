{
  inputs = {
    nixpkgs.url = "github:NixOS/nixpkgs/nixpkgs-unstable";

    nix-darwin = {
      url = "github:nix-darwin/nix-darwin/master";
      inputs.nixpkgs.follows = "nixpkgs";
    };

    home-manager = {
      url = "github:nix-community/home-manager";
      inputs.nixpkgs.follows = "nixpkgs";
    };
    nix-homebrew.url = "github:zhaofengli/nix-homebrew";
    homebrew-core = {
      url = "github:homebrew/homebrew-core";
      flake = false;
    };
    homebrew-cask = {
      url = "github:homebrew/homebrew-cask";
      flake = false;
    };
  };

  outputs =
    inputs@{
      self,
      nix-darwin,
      nixpkgs,
      home-manager,
      nix-homebrew,
      homebrew-core,
      homebrew-cask,
    }:
    let
      configuration =
        { pkgs, config, ... }:
        {
          # nixpkgs의 mise 2026.11.6은 native-tls로 빌드되어 TLS 1.3 서버에 연결하지 못한다
          # (https://github.com/jdx/mise/issues/16409). 2026.12.2에서 고쳐졌으나(PR #16410)
          # nixpkgs-unstable이 아직 따라오지 못해 공식 릴리스 바이너리로 대체한다.
          # 지울 조건: nixpkgs의 mise가 2026.12.2 이상이 되면 이 overlay를 지운다
          # (https://github.com/NixOS/nixpkgs/issues/597104).
          nixpkgs.overlays = [
            (final: prev: {
              mise =
                let
                  version = "2026.12.5";
                  completions = {
                    zsh = prev.fetchurl {
                      url = "https://raw.githubusercontent.com/jdx/mise/v${version}/completions/_mise";
                      hash = "sha256-AECSKOEkqfZJlrIeTJWN+53HGpUjJjYc9wpnu9WfnIk=";
                    };
                    bash = prev.fetchurl {
                      url = "https://raw.githubusercontent.com/jdx/mise/v${version}/completions/mise.bash";
                      hash = "sha256-Nd76SL4M+98V11YxmpelnLv+1DApOX9aEKtCctqtfsw=";
                    };
                    fish = prev.fetchurl {
                      url = "https://raw.githubusercontent.com/jdx/mise/v${version}/completions/mise.fish";
                      hash = "sha256-bOWjfvIJl7RVZqvh/t2Y8Gs3DjzYs+xeA5pRztIunAg=";
                    };
                  };
                in
                prev.stdenvNoCC.mkDerivation {
                  pname = "mise";
                  inherit version;

                  src = prev.fetchurl {
                    url = "https://github.com/jdx/mise/releases/download/v${version}/mise-v${version}-macos-arm64.tar.gz";
                    hash = "sha256-nO9E/p6llBpjdOGJzs/IBcABfd+HH+oTi7Dm9ljjl4o=";
                  };

                  sourceRoot = "mise";
                  dontStrip = true;
                  nativeBuildInputs = [ prev.installShellFiles ];
                  # 릴리스 바이너리의 서명을 보존하려고 fixup(strip·patch)을 하지 않는다.
                  dontFixup = true;

                  installPhase = ''
                    runHook preInstall
                    install -Dm755 bin/mise "$out/bin/mise"
                    install -Dm644 man/man1/mise.1 "$out/share/man/man1/mise.1"
                    # completion은 릴리스 tarball에 없어 같은 태그의 소스 저장소 completions/ 파일을 쓴다(nixpkgs도 소스의 같은 파일을 설치한다).
                    installShellCompletion \
                      --zsh ${completions.zsh} \
                      --bash ${completions.bash} \
                      --fish ${completions.fish}
                    # nixpkgs의 mise처럼 self-update를 끈다. 업데이트는 nix가 맡는다.
                    mkdir -p "$out/lib/mise"
                    touch "$out/lib/mise/.disable-self-update"
                    runHook postInstall
                  '';

                  meta = {
                    description = "Dev tools, env vars, and task runner (official release binary)";
                    homepage = "https://mise.jdx.dev";
                    platforms = [ "aarch64-darwin" ];
                    mainProgram = "mise";
                  };
                };
            })
          ];

          environment.systemPackages = with pkgs; [
            vim
            ripgrep
            fd
            fzf
            jq
            mise
            corepack
            uv
            awscli2
            gh
            yt-dlp
            ffmpeg
            deno
          ];

          fonts.packages = [
            pkgs.nerd-fonts.hack
            pkgs.d2coding
          ];

          nix.settings.experimental-features = "nix-command flakes";

          nixpkgs.hostPlatform = "aarch64-darwin";

          system.configurationRevision = self.rev or self.dirtyRev or null;

          system.stateVersion = 6;

          system.primaryUser = "sanghyeon";

          # hidutil 키 매핑(Apple TN2450). 모든 키보드에 적용된다.
          # 활성화 스크립트는 nxr 때 즉시 적용하고, 아래 user agent는 재부팅·로그인 때 다시 적용한다.
          system.keyboard = {
            enableKeyMapping = true;
            remapCapsLockToControl = true;
            userKeyMapping = [
              # right_command(0x7000000E7) -> caps_lock(0x700000039)
              {
                HIDKeyboardModifierMappingSrc = 30064771303;
                HIDKeyboardModifierMappingDst = 30064771129;
              }
            ];
          };

          launchd.user.agents.keyboard-mapping.serviceConfig = {
            ProgramArguments = [
              "/usr/bin/hidutil"
              "property"
              "--set"
              (builtins.toJSON { UserKeyMapping = config.system.keyboard.userKeyMapping; })
            ];
            RunAtLoad = true;
          };

          nix-homebrew = {
            enable = true;
            user = "sanghyeon";

            taps = {
              "homebrew/homebrew-core" = homebrew-core;
              "homebrew/homebrew-cask" = homebrew-cask;
            };

            mutableTaps = false;

          };

          homebrew = {
            enable = true;
            onActivation = {
              autoUpdate = true;
              upgrade = true;
              cleanup = "zap";
            };
            taps = builtins.attrNames config.nix-homebrew.taps;
            brews = [
              "mas"
            ];

            casks = [
              "claude"
              "claude-code"
              "google-chrome"
              "visual-studio-code"
              "aldente"
              "logi-options+"
              "figma"
              "slack"
              "orbstack"
            ];

            masApps = {
              KakaoTalk = 869223134;
              CleanMyMac = 1339170533;
              Xcode = 497799835;
              "Final Cut Pro" = 1631624924;
            };
          };
        };
    in
    {
      darwinConfigurations.mbp = nix-darwin.lib.darwinSystem {
        modules = [
          nix-homebrew.darwinModules.nix-homebrew
          configuration
          home-manager.darwinModules.home-manager
          {
            users.users.sanghyeon.home = "/Users/sanghyeon";
            home-manager.useGlobalPkgs = true;
            home-manager.useUserPackages = true;
            home-manager.backupFileExtension = "bak";
            home-manager.users.sanghyeon = import ./home.nix;
          }
        ];
      };
    };
}
