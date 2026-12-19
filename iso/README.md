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
| Ctrl+Alt+F2 | Conectar no Wi-Fi (tela `nmtui`). Cabo de rede funciona sem configurar. |
| Ctrl+Alt+F1 | Volta para o SKYPRO |
| Sair pelo menu do app | Desliga o PC |

## Limites (versão inicial)

- **Só Intel** (placas de vídeo integradas e Arc). Outros fabricantes não têm os drivers de vídeo incluídos.
- **Ao vivo:** o login e o Wi-Fi não ficam salvos entre reinícios. Instalação no disco e dados persistentes ficam para uma próxima versão.
- Não há tela de Wi-Fi dentro do app; use o Ctrl+Alt+F2.
- **Ainda não foi testada em hardware real.** A receita foi escrita conforme os manuais do Debian 13, mas o primeiro boot pode revelar ajustes (drivers, resolução, áudio). Mande o que aparecer.

## Como é feita

`auto/config` define a imagem (`lb config`), `config/package-lists` lista os pacotes, o `.deb` do SKYPRO entra por `config/packages.chroot`,
`config/includes.chroot_after_packages` traz os scripts de sessão (`skyos-session`, `skyos-wifi`) e o hook `0100-skyos.hook.chroot` faz os ajustes finais.
O usuário `sky` é criado no hook (sem senha) e entra sozinho nos terminais (autologin do `live-config`, com `username=sky`). O `.bash_profile` dele abre o Cage com o app no tty1.
Se o Cage falhar, o terminal fica aberto com a mensagem de erro em vez de ficar reiniciando.
