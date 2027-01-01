# RYZEN: no tty1 abre a interface em tela cheia; no tty2, o gerenciador de Wi-Fi.
# Vale igual no modo ao vivo e no sistema instalado (usuario criado no Calamares).
if [ -z "${WAYLAND_DISPLAY:-}" ]; then
	case "$(tty)" in
		/dev/tty1)
			# Sem XDG_RUNTIME_DIR o sway nem abre; garante um, caso o logind falhe.
			if [ -z "${XDG_RUNTIME_DIR:-}" ] || [ ! -d "$XDG_RUNTIME_DIR" ]; then
				XDG_RUNTIME_DIR="/tmp/runtime-$(id -u)"
				mkdir -p "$XDG_RUNTIME_DIR" && chmod 700 "$XDG_RUNTIME_DIR"
				export XDG_RUNTIME_DIR
			fi
			# Tenta o sway algumas vezes (GPU/driver pode demorar a subir no 1o boot
			# instalado); se nao for, cai no Cage. Nunca fica so tela preta sem aviso.
			tries=0
			while [ "$tries" -lt 3 ]; do
				sway -c /etc/skyos/sway.conf && break
				tries=$((tries + 1))
				sleep 2
			done
			if [ "$tries" -ge 3 ]; then
				cage -d -s -- /usr/local/bin/skyos-session
			fi
			echo
			echo "A interface do RYZEN foi encerrada. Para tentar de novo:"
			echo "  sway -c /etc/skyos/sway.conf"
			echo "Registro da sessao: ~/.cache/skyos-session.log"
			;;
		/dev/tty2) exec /usr/local/bin/skyos-wifi ;;
	esac
fi
