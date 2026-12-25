# Paths
backup_dir := 'backup'
extensions_dir := backup_dir / 'extensions'
extension_configs_path := backup_dir / 'extension-configs.dconf'

set fallback

[private]
@default:
  just --list --unsorted

# Backup extensions and their config
backup-extensions:
  #!/usr/bin/env bash

  mkdir -p {{backup_dir}}

  # Remove old extensions
  rm -rf {{extensions_dir}}

  cp -r ~/.local/share/gnome-shell/extensions {{extensions_dir}} # Backup extensions
  dconf dump /org/gnome/shell/extensions/ > {{extension_configs_path}} # Backup extension configs

# Restore extensions and their config
restore-extensions:
  cp -r {{extensions_dir}} ~/.local/share/gnome-shell/extensions
  dconf load /org/gnome/shell/extensions/ < {{extension_configs_path}} # Load extension configs

# Stows all configs
[working-directory: './configs']
stow +apps="*":
  #!/usr/bin/env zsh

  # Take into consideration the inital stow when .zshrc is not in ~ yet.
  [[ -f ~/.zshrc ]] && source ~/.zshrc
  command -v coloured &>/dev/null || coloured(){ shift; echo "$@" }

  for app in {{apps}}; do
    # These apps write their own files next to ours, which must stay out of the repo
    if [[ "$app" == "opencode" || "$app" == "systemd" ]]; then
      stow -t "$HOME" --no-folding -R "$app"
    else
      stow -t "$HOME" -R "$app"
    fi


    if (($? == 0)); then
      coloured 4 "Stowed '$app'"
    else
      coloured 1 "Could not stow '$app'"
    fi

  done

# Add all, commit, pull, and push
commit:
  git add .
  git commit
  git pull
  git push

# Edit justfile
@edit:
  nvim justfile
