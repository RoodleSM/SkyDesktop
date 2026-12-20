# SkyOS (ISO para PC Intel)

Sistema Linux mínimo (Debian 13) que liga direto no **SKYPRO** em tela cheia, no estilo do modo jogo do SteamOS.
Roda ao vivo a partir do pendrive (nada é instalado no disco).

## Gerar a ISO

No GitHub: **Actions → ISO → Run workflow**. Em 15 a 30 minutos a ISO (`SkyOS-intel-amd64.iso`, ~1,5 GB) aparece em **Artifacts**.

## Usar

1. Grave no pendrive com o [Rufus](https://rufus.ie) (modo **DD**) ou o [balenaEtcher](https://etcher.balena.io).
2. Inicie o PC pelo pendrive (UEFI). Se não iniciar, desative o *Secure Boot* na BIOS.
3. O SKYPRO abre sozinho. Entre com a conta NVIDIA pelo **código/QR** (o PC não tem navegador: abra o endereço no celular).

| Tecla | O que faz |
| --- | --- |
| Wi-Fi | Se não houver internet ao ligar, a tela **Conectar ao Wi-Fi** abre sozinha. Depois, use o botão Wi-Fi na barra lateral (ou na tela de login). Cabo de rede funciona sem configurar. |
| Bluetooth | Botão **Bluetooth** na barra lateral (ou o ícone da barra de baixo): lista controles, teclados, mouses e fones, e pareia com um clique. Teclados que pedem um código mostram o código na tela. |
| Conta | Aba **Conta**: entrar com a NVIDIA (código/QR), foto e nome do perfil. O app abre direto na Início, sem tela de login. |
| Ctrl+Alt+F2 | Plano B: conectar no Wi-Fi em modo texto (`nmtui`), caso a tela do app não abra. |
| Ctrl+Alt+F1 | Volta para o SKYPRO |
| Sair pelo menu do app | Desliga o PC |

## Latência

A imagem já vem ajustada para o stream: economia de energia do Wi-Fi desligada, CPU em modo desempenho e decodificação de vídeo por hardware (VA-API) pedida ao Chromium. O app já zera o buffer de jitter do WebRTC. Para o melhor resultado, use **cabo de rede** ou Wi-Fi de 5 GHz. A tecla F3 mostra as estatísticas do stream para comparar.

## Limites (versão inicial)

- **Só Intel** (placas de vídeo integradas e Arc). Outros fabricantes não têm os drivers de vídeo incluídos.
- **Ao vivo:** o login e o Wi-Fi não ficam salvos entre reinícios. Instalação no disco e dados persistentes ficam para uma próxima versão.
- A senha do Wi-Fi (e o nome do perfil) são digitados num **teclado físico** (ainda não há teclado na tela). Mouse e teclado USB ou Bluetooth funcionam.
- **Ainda não foi testada em hardware real.** A receita foi escrita conforme os manuais do Debian 13, mas o primeiro boot pode revelar ajustes (drivers, resolução, áudio). Mande o que aparecer.

## Como é feita

`auto/config` define a imagem (`lb config`), `config/package-lists` lista os pacotes, o `.deb` do SKYPRO entra por `config/packages.chroot`,
`config/includes.chroot_after_packages` traz os scripts de sessão (`skyos-session`, `skyos-wifi`) e o hook `0100-skyos.hook.chroot` faz os ajustes finais.
O usuário `sky` é criado no hook (sem senha) e entra sozinho nos terminais (autologin do `live-config`, com `username=sky`). O `.bash_profile` dele abre o Cage com o app no tty1.
Se o Cage falhar, o terminal fica aberto com a mensagem de erro em vez de ficar reiniciando.
