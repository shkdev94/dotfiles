export EDITOR="vim"

# keybindings
bindkey '^F' autosuggest-accept

# aliases
alias nxr="sudo darwin-rebuild switch --flake ~/.dotfiles#mbp"
alias nxu="nix flake update --flake ~/.dotfiles"

# Activate mise after other PATH changes so managed runtimes take precedence.
eval "$(mise activate zsh)"
