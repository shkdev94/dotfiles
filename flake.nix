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
