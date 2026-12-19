# SkyOS: no tty1 abre o SKYPRO em tela cheia (Cage); no tty2 abre o gerenciador de Wi-Fi.
if [ -z "${WAYLAND_DISPLAY:-}" ]; then
	case "$(tty)" in
		/dev/tty1) exec cage -d -s -- /usr/local/bin/skyos-session ;;
		/dev/tty2) exec /usr/local/bin/skyos-wifi ;;
	esac
fi
