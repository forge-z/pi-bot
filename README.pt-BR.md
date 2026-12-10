[English](README.md) | Português (BR)

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="assets/logo/c-wordmark.svg">
    <source media="(prefers-color-scheme: light)" srcset="assets/logo/c-wordmark-on-light.svg">
    <img alt="Pi Bot" src="assets/logo/c-wordmark-on-light.svg" width="360">
  </picture>
</p>

# Pi Bot

O Pi Bot é um assistente pessoal de IA para Telegram ou WhatsApp. Ele roda sem interface gráfica, sobre Node.js e SQLite, e usa o ambiente de execução do [Pi](https://pi.dev) e o pacote `@earendil-works/pi-durable` para manter o histórico das conversas e executar o trabalho. Uma implantação com Docker usa um contêiner para o bot e um volume de dados.

**Beta.** Pronto para uso no dia a dia. A configuração e os comandos podem mudar entre versões. [Site do projeto](https://forge-z.github.io/pi-bot/).

## Requisitos

- Node.js 24 ou superior para uma instalação direta com Node, ou Docker Engine com Compose v2.24+.
- Um token de bot do Telegram e os IDs numéricos dos usuários autorizados, ou um telefone para parear com o WhatsApp. Escolha um gateway por instalação.
- Credenciais de um modelo de texto compatível, ou uma assinatura ChatGPT Plus/Pro para usar OAuth do ChatGPT/Codex.
- Um `DATA_DIR` persistente e com permissão de escrita. Preserve o diretório inteiro entre reinicializações e atualizações, incluindo `app.sqlite`, `durable.sqlite`, arquivos auxiliares do SQLite, configuração, credenciais, arquivos da sessão do WhatsApp, memória, instruções do operador e artefatos das tarefas.

## Início rápido

Clone o repositório.

```sh
git clone https://github.com/forge-z/pi-bot.git
cd pi-bot
```

### Docker Compose

```sh
cp .env.example .env
docker compose up -d --build
docker compose exec pi-bot npm run setup
```

O Compose monta o volume nomeado `pi_bot_data` em `/app/data` (`DATA_DIR`). O contêiner pode iniciar antes da configuração, e todas as entradas em `.env` são opcionais. Escolha **Save and restart gateway** ao terminar a configuração.

### Node sem Docker

```sh
npm ci
export DATA_DIR="$PWD/data"
mkdir -p "$DATA_DIR"
npm run build
npm run setup
npm start
```

Use o mesmo `DATA_DIR` sempre que iniciar o bot. Nos dois tipos de instalação, escolha **Setup gateway** e **Text model** no menu de configuração. Depois, envie `/status` em uma conversa autorizada para verificar a conexão.

## Configuração

O Pi Bot carrega [config.default.yaml](config.default.yaml) e aplica por cima as configurações de `$DATA_DIR/config.yaml` (ou do caminho definido em `CONFIG_FILE`). Dicionários são mesclados recursivamente, listas substituem a lista padrão inteira e `null` remove uma chave. O caminho usual é `/app/data/config.yaml` no Docker ou `./data/config.yaml` na instalação direta com Node mostrada acima.

Refaça o build após alterar o código (`docker compose up -d --build` ou `npm run build`). Reinicie o gateway após mudar a configuração. As variáveis de ambiente têm prioridade sobre os valores salvos. Consulte [.env.example](.env.example).

O menu de configuração também permite ajustar modelos de imagem e áudio, MCP e ferramentas web. Consulte [a configuração do gateway e do ambiente de execução](docs/coolify.md#gateway-and-runtime-setup) para modelos alternativos, busca na web, previsão do tempo, instruções do operador e memória, e [a configuração e solução de problemas do WhatsApp](docs/coolify.md#whatsapp) para pareamento e comportamento das conversas.

Consulte [o catálogo de modelos e os níveis de raciocínio](docs/coolify.md#model-catalog-and-reasoning) para ver as opções de cada provedor, incluindo Ollama.

### WhatsApp Agent Platform (opcional)

A API oficial de agentes de terceiros do WhatsApp é um canal separado e opcional, desligado por padrão. Para usar:

1. No WhatsApp, abra **Settings > Agents** e crie um agente (os nomes dos menus variam conforme o idioma do aplicativo).
2. Na conversa do agente, abra **Chat info > API key** e copie a chave.
3. Rode `npm run setup`, abra **Setup gateway** e escolha **3 - WhatsApp via API (official agent platform)**.
4. Cole a chave. O assistente a valida com uma única requisição, salva no volume só se a plataforma aceitar e depois use **Save and restart gateway**.

Se `WA_AGENT_TOKEN` (ou `WA_AGENT_TOKEN_FILE`) estiver definida, o assistente oferece usá-la, e ela tem precedência sobre a chave salva no boot. Escolher Telegram ou WhatsApp (Baileys) de novo volta para esse gateway e mantém a chave e o estado do agente no volume. Avançado: em vez disso, defina `WA_AGENT_TOKEN` e `whatsapp_agent.enabled: true` em `$DATA_DIR/config.yaml` manualmente.

Limitações: o agente só conversa com a conta do WhatsApp que o criou (sem grupos, sem outras conversas). Os agentes estão disponíveis só em alguns países. Essas conversas **não têm criptografia de ponta a ponta**: passam pela Meta e são processadas pelo provedor do modelo, então não use o canal para dados que exigem E2EE. Consulte [o canal WhatsApp Agent Platform](docs/whatsapp-agent.md) (em inglês).

## Comandos

O Telegram registra automaticamente seu menu de comandos. No WhatsApp, digite os comandos na conversa.

| Comando                | O que faz                                                                                    |
| ---------------------- | -------------------------------------------------------------------------------------------- |
| `/model`               | Escolhe um modelo para esta conversa.                                                        |
| `/thinking`            | Escolhe o nível de raciocínio do modelo.                                                     |
| `/crons`               | Gerencia agendamentos no Telegram ou ativa e desativa agendamentos existentes no WhatsApp.   |
| `/goal`                | Acompanha uma condição ou o merge de um PR no Telegram.                                      |
| `/new`                 | Inicia uma nova conversa e preserva a anterior.                                              |
| `/resume`              | Retoma trabalho interrompido por uma falha ou limpa a pendência de um resultado MCP incerto. |
| `/stop`                | Cancela o trabalho atual.                                                                    |
| `/queue <message>`     | Guarda uma mensagem para o próximo turno se o bot estiver ocupado.                           |
| `/compact [focus]`     | Compacta o histórico da conversa, com um foco opcional.                                      |
| `/status`              | Mostra o modelo, o uso, os servidores MCP, a execução atual e a versão.                      |
| `/receipt [n]`         | Mostra o recibo de um turno, contando a partir do mais recente.                              |
| `/telemetry [hours]`   | Mostra a telemetria de latência e tokens dos turnos na janela de horas informada.            |
| `/proactivity on\|off` | Pausa ou retoma avisos proativos e alertas agendados.                                        |
| `/job`                 | Mostra o estado, o tempo decorrido e o PR ou erro do último job assíncrono.                  |
| `/approvals`           | Lista as leituras que você permitiu de forma permanente.                                     |
| `/revoke <n>`          | Revoga uma permissão permanente.                                                             |
| `/memory`              | Mostra a memória salva.                                                                      |
| `/forget <text>`       | Remove as linhas correspondentes da memória em Markdown.                                     |
| `/help`                | Mostra a ajuda na conversa.                                                                  |
| `/start`               | Mostra a ajuda na conversa.                                                                  |

Consulte [comandos e turnos em andamento](docs/durable-tasks.md#chat-commands-and-active-turns) e [objetivos persistentes](docs/durable-tasks.md#persistent-goals) para ver o comportamento e exemplos.

## MCP

Use **MCP platform** no menu de configuração para conectar Executor, Composio, Upsy ou um gateway próprio.
Para usar uma lista personalizada de servidores, defina `MCP_CONFIG_FILE` ou `MCP_SERVERS_JSON`. Essa lista substitui os servidores selecionados no menu.
Cada entrada dessa lista pode definir `mode` como `direct` ou `deferred`. Um servidor `deferred` deixa os schemas das ferramentas fora do prompt até o modelo carregá-los com `tool_search`; as ferramentas listadas em `alwaysLoad` continuam oferecidas. Uma entrada sem `mode` passa a ser `deferred` quando os schemas das ferramentas fora de `alwaysLoad` ultrapassam `mcp_defer_above_bytes` no `config.yaml` (padrão `16000` bytes; `0` desliga a regra). Caso contrário, continua `direct`. Um `mode` explícito nunca é substituído. Os servidores escolhidos no menu seguem a mesma regra. O limite é lido na inicialização.
Consulte [a configuração e a autenticação do MCP](docs/mcp-uncertain.md#connect-mcp-servers) para ver credenciais, exemplos de servidores e classificação de ferramentas.

## Subagentes

Defina `subagents.enabled: true` em `$DATA_DIR/config.yaml` e reinicie para permitir a delegação.
Os subagentes usam o mesmo modelo para operações MCP de leitura e retornam seu texto final. `/stop` interrompe a execução deles.
Consulte [a configuração e os limites dos subagentes](docs/subagents.md).

## Jobs assíncronos

Jobs assíncronos registrados continuam após o turno da conversa. Um processo consulta o estado e entrega os resultados na conversa ou no tópico de origem.
Use `/job` para ver a observação mais recente registrada.
Consulte [os manifestos de jobs e a configuração do sandbox](docs/jobs.md).

## Tarefas duráveis

Peça na conversa para criar uma tarefa durável com um objetivo ou para redirecionar uma tarefa em andamento pelo ID.
Revise o artefato em Markdown e aceite a versão atual, ou rejeite o resultado com um motivo para solicitar outra tentativa.
Uma tarefa interrompida pode ser rejeitada do mesmo jeito para rodar de novo.
Jobs de código disparados por uma tarefa enviam atualizações à conversa de origem. Consulte [os fluxos de trabalho com tarefas duráveis](docs/durable-tasks.md).

## Segurança

- As decisões de aprovação cabem ao usuário. O Pi Bot nunca aceita uma aprovação em nome do usuário.
- Proteja o host e o volume de dados, que contêm o histórico das conversas, as credenciais e os registros de execução. Trate o retorno do MCP como dados não confiáveis. Consulte [a verificação e os limites do ambiente de execução](docs/verification.md).
- O [canal opcional WhatsApp Agent Platform](docs/whatsapp-agent.md) não tem criptografia de ponta a ponta. Não o use para dados que exigem E2EE.
- O repositório usa Gitleaks para detectar segredos. Consulte [a detecção de segredos](docs/secret-scanning.md) para conhecer o fluxo e o comando local, e [os resultados MCP incertos](docs/mcp-uncertain.md) para lidar com operações de escrita de resultado desconhecido.

## Atualização e rollback

Antes de atualizar, pare todos os processos que gravam no volume. Crie um backup consistente do volume inteiro e de seus bancos de dados, incluindo o WAL do SQLite e os arquivos de estado, antes de trocar o binário. Para reverter, restaure o binário anterior e o backup feito antes da atualização. Use apenas uma versão por vez com cada banco de dados. Consulte [implantação e rollback](docs/coolify.md#8-update-or-roll-back).

## Estrutura do repositório

| Caminho                                    | Conteúdo                                           |
| ------------------------------------------ | -------------------------------------------------- |
| [src/](src/)                               | Gateway, ambiente de execução e ferramentas        |
| [test/](test/)                             | Testes                                             |
| [scripts/](scripts/)                       | Scripts de configuração, diagnóstico e implantação |
| [docs/](docs/)                             | Referências para operadores                        |
| [docker-compose.yml](docker-compose.yml)   | Serviços em contêineres e volume de dados          |
| [config.default.yaml](config.default.yaml) | Configuração padrão                                |
| [CHANGELOG.md](CHANGELOG.md)               | Histórico de versões                               |

## Licença

[MIT](LICENSE). Consulte [os avisos de terceiros](THIRD_PARTY_NOTICES.md).
