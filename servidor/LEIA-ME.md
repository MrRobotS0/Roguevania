# moksha.com.br: site, contas e jogo

Quem abre `moksha.com.br` vê a landing (`site/index.html`). Para jogar é preciso
ter conta e personagem, criados em `conta.html`. O jogo fica em `/jogar/`, e o
nginx só entrega os arquivos dele depois de perguntar à API se há sessão válida
com personagem.

| No servidor | O que é | Vem de |
|---|---|---|
| `/var/www/moksha/` | landing, wiki e `conta.html` | `site/` |
| `/var/www/moksha/jogar/` | build web do Godot | `tools/publicar_web.py` |
| `/opt/moksha-api/` | API (Node 20), serviço `moksha-api`, porta 127.0.0.1:3310 | `servidor/api/` |
| `/etc/moksha-api.env` | banco e SMTP (fora do git) | `servidor/moksha-api.env.exemplo` |
| banco `moksha` (Postgres 16) | contas, personagens, sessões, saves | `servidor/api/schema.sql` |
| `/etc/nginx/sites-available/moksha.com.br` | nginx | `servidor/nginx_moksha.conf` |

## API

| Rota | Faz |
|---|---|
| `POST /api/cadastro` `{email, senha}` | cria a conta e já entra |
| `POST /api/entrar` `{email, senha}` | entra (cookie `moksha_sess`, 30 dias) |
| `POST /api/sair` | sai |
| `GET /api/me` | `{logado, email, nome}` |
| `POST /api/personagem` `{nome}` | cria o personagem (um por conta, nome único) |
| `GET /api/save` / `PUT /api/save` `{rev, data}` | o legado (`Meta.data`) do jogo |
| `POST /api/esqueci` `{email}` / `POST /api/redefinir` `{token, senha}` | recuperação de senha por e-mail |
| `GET /api/gate` | 204 ou 401, usado pelo nginx antes de `/jogar/` |
| `GET /api/conta` | o painel da conta: e-mail, números, aparelhos conectados e compras |
| `POST /api/conta/usuario` `{usuario, senha}` / `POST /api/conta/email` `{email, senha}` | trocar usuário; trocar e-mail (só vale depois do link mandado ao endereço novo: `POST /api/conta/email/confirmar` `{token}`) |
| `POST /api/conta/desconectar` `{id?}` | sai de um aparelho, ou de todos os outros sem `id` |
| `GET /api/conta/dados` | cópia de tudo o que guardamos da conta (LGPD) |
| `GET /api/loja` / `POST /api/loja/comprar` `{item}` / `GET /api/loja/pedido?id=` | catálogo, compra e situação do pedido |
| `POST /api/loja/cancelar` `{pedido}` | desistiu no Stripe: fecha o pedido e a página de pagamento |
| `POST /api/loja/reembolso` `{pedido, motivo}` | até 7 dias; só marca e avisa. Quem devolve é o dono, no Stripe, e o aviso do Stripe muda o pedido para estornado |
| `GET /api/admin/vendas`, `GET /api/admin/contas?busca=`, `POST /api/admin/presentear` `{nome, item}` | usados pelo painel |
| `POST /api/trocar-senha` `{atual, nova}` / `POST /api/excluir-conta` `{senha}` | conta (excluir apaga tudo: LGPD) |
| `POST /api/partida` | telemetria: um resumo por partida (o jogo manda sozinho no navegador) |
| `GET /api/ranking?tipo=dia\|semana\|ondas&chave=` | ranking, calculado dos saves |
| `GET /api/perfil?nome=` | perfil público do personagem |
| `POST /api/feedback` `{tipo, texto}` | bug ou sugestão (vai também para o Discord se houver `DISCORD_WEBHOOK`) |
| `GET /api/admin/resumo` | painel em `/admin.html`, só para os e-mails de `ADMIN_EMAILS` |

A loja só anuncia os meios de pagamento ligados na conta do Stripe (pergunta de hora em hora). Para o
Pix aparecer, basta ligar o Pix no Stripe. A situação `cancelado` sai para o jogo como `recusado`, que ele já conhece.

Testes: `DATABASE_URL=postgres://.../moksha_teste node --test teste.js` em `servidor/api` (banco local
descartável, Stripe e e-mail falsos; recusa qualquer outro banco, porque apaga tudo).

Sem `SMTP_HOST` no `.env`, a troca de e-mail fica fora do ar na página e o link de "esqueci a senha" só aparece em
`journalctl -u moksha-api`.

## O jogo no navegador

`scripts/autoload/meta.gd`: no navegador, o legado vem de `/api/save` ao abrir e
cada `save()` manda uma cópia para lá (com um número `rev` crescente, para o
servidor ignorar o que chegar fora de ordem). A tela de carregamento é
`web/shell.html` (html/custom_html_shell do preset Web); o ícone da aba vem de
`site/img/icone*.png`. O progresso que um navegador já
tinha antes das contas vai para a primeira conta que entrar nele. No Windows e
nos testes nada muda.

## Páginas

`conta.html`, `ranking.html`, `perfil.html?nome=`, `privacidade.html`, `admin.html`
(estilo em `site/estilo.css`, idioma e API em `site/comum.js`). O topo e o rodapé de TODAS as
páginas, landing e wiki incluídas, vêm de `site/topo.js` e `site/topo.css`: mexer no menu é só lá.
As cores de cada manto da loja vêm de `site/dados/loja.json`, gerado por `tools/gerar_wiki.py`. Os nomes das
conquistas e aparências vêm de `site/dados/jogo.json`, gerado por
`tools/dados_site.py` a partir dos dados do jogo.

## Servidor

`servidor/preparar_servidor.sh` (roda como root; pode rodar de novo): chave de
publicação, fail2ban no SSH e backup diário do banco (`moksha-backup.timer`,
03:30, 30 dias em `/var/backups/moksha`). Para mandar uma cópia para fora,
instale o rclone, configure um remoto e crie `/etc/moksha-backup.env` com
`RCLONE_REMOTE=nome:pasta`. Restaurar: `pg_restore --clean -d "$DATABASE_URL" arquivo.dump`.

## Atualizar

Tudo de uma vez: `python tools/publicar.py` (testes, export, dados do site,
site, jogo e API; `--so-site` para só as páginas). Usa `.publicar_web`
(`root@2.25.121.5`) e a chave `~/.ssh/moksha_ed25519`.

Partes:

- Jogo: `python tools/publicar_web.py` (troca `/var/www/moksha/jogar`).
- Site: copiar `site/` para `/var/www/moksha/` sem apagar `jogar/` nem os `.import`.
- API: copiar `servidor/api/` para `/opt/moksha-api/`, `npm ci --omit=dev` e
  `systemctl restart moksha-api`.
