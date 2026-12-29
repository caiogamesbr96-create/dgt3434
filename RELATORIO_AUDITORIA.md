# CineStream — Relatório de auditoria, correção e otimização

Escopo: versão React + TypeScript + Capacitor do projeto (pasta `src/`), que é a que roda no
navegador, no iOS e no modo TV da interface web.

**Importante:** o aplicativo Android/Android TV nativo (pasta `app/`, Kotlin + Jetpack Compose)
**não foi alterado**. Ele tem código próprio de catálogos (`CineStreamViewModel.kt`,
`StremioApiClient.kt`) e não pôde ser compilado nem testado neste ambiente (sem Android SDK).
As causas descritas abaixo provavelmente existem lá também, mas isso não foi verificado.

## 1. Diagnóstico (causas reais encontradas no código)

### Lentidão dos catálogos (menu lateral leve, catálogos pesados)
1. **Memoização anulada.** `MediaPosterCard` e `CatalogCarouselSection` usam `memo`, mas recebiam
   funções recriadas a cada renderização (`openMetaDetail`, `onRetry`, `onLoadMore`, e um
   `onFocusItem` novo por cartaz). Resultado: todo cartaz era renderizado de novo a cada mudança
   de estado do app.
2. **Todas as fileiras eram recriadas quando uma chegava.** `visibleSections` copiava todas as
   seções (`{...sec}`) a cada atualização; com ~26 fileiras, cada catálogo que terminava de
   carregar re-renderizava as outras 25.
3. **Todos os catálogos eram pedidos ao abrir a aba** (um a cada 200 ms, sem limite de
   simultâneos) e **não eram cancelados** ao trocar de aba.
4. **O cache era ignorado:** fileiras com cache eram pedidas de novo com `bypassCache` e
   `cache: 'no-store'` a cada abertura.
5. **Recarga em cascata na inicialização:** cada manifesto atualizado em segundo plano mudava
   `addons` e reconstruía/recarregava todos os catálogos.
6. Janela de fileiras e de cartazes só existia no modo "extreme"; nos outros modos todos os
   cartazes de todas as fileiras eram montados (100+ no início).

### Cinemeta ("não respondeu a tempo")
- O serviço respondeu normalmente nos testes (manifesto ~50 ms; catálogos 150–220 ms, com um
  redirecionamento 307 para `cinemeta-catalogs.strem.io`, CORS liberado). O problema estava no cliente:
- **Respostas de 115 KB a 745 KB por página** (elenco, roteiristas, tabelas de popularidade). Acima de
  380 mil caracteres o cache persistente recusava gravar — então *Séries Populares* e *Animações*
  **nunca ficavam em cache** e não havia nada para mostrar quando a rede falhava. As respostas
  inteiras também ficavam no cache em memória.
- **Tempo limite de 30 s × 3 tentativas + 2 proxies de 30 s**: uma falha podia segurar a fileira
  por ~2,5 minutos.
- Os catálogos `last-videos` e `calendar-videos` (que exigem uma lista de ids) eram pedidos sem
  parâmetro e apareciam como fileiras com 100 títulos sem sentido. O catálogo `year` exige
  `genre` e era pedido sem ele.

### King Cine
- O servidor (`79-182-27-188.sslip.io`) respondeu em 0,6–0,8 s nos testes, com CORS liberado.
  Sem autenticação. 14 catálogos do tipo `tv`.
- **Fila única serial:** todas as requisições do King Cine passavam por uma fila de 1 por vez.
  Com 14 catálogos pedidos de uma vez, uma requisição lenta ou com erro (até ~2,5 min cada,
  ver acima) travava todas as seguintes.
- O manifesto padrão embutido no código tem `catalogs: []`; as fileiras só aparecem depois da
  atualização do manifesto, que era sequencial e ficava presa atrás do addon Kydra (bloqueado
  por CORS no navegador).

### Painel "Extreme TV Box" existente
- Mostrava **valores inventados**: "Cinemeta: Online (30s)" fixo no código; RAM total assumida
  como 1024 MB quando o sistema não informa; "RAM usada" = 45% do total; "RAM livre estimada".
- Os botões "Otimização Automática de Hardware" e "Modo de Economia Máxima" **não tinham
  nenhum efeito** (as opções não eram lidas em lugar nenhum).

### Outros
- Uma resposta JSON qualquer de proxy era aceita como manifesto (o addon Kydra virava um addon
  chamado "Addon", sem catálogos).

## 2. O que foi alterado

| Arquivo | Alteração |
| --- | --- |
| `src/services/netRuntime.ts` (novo) | Cache LRU com limite, limitador de concorrência global e por provedor (com cancelamento), registro de saúde por provedor com disjuntor, backoff exponencial com jitter. |
| `src/services/stremioApi.ts` | Nova camada de requisição: tempo limite configurável (10–15 s conforme o perfil), até 3 tentativas com backoff exponencial, orçamento total por requisição (25–35 s), `AbortController` de ponta a ponta, requisições idênticas compartilhadas, isolamento por provedor (fila serial do King Cine removida), disjuntor de 30 s após 3 falhas seguidas, validação de JSON/manifesto, cache em memória com limite, cache persistente com limite de itens, **redução das respostas de catálogo** aos campos usados (resolve o cache do Cinemeta), origem do dado (`network`/`memory`/`persisted`/`stale`). 404/400/401/410 não são repetidos nem enviados a proxies. |
| `src/utils/catalogLoader.ts` | Ignora catálogos que exigem parâmetros que a tela não tem; envia a primeira opção quando `genre` é obrigatório. |
| `src/App.tsx` | Fileiras só são pedidas quando chegam perto da tela; cancelamento ao trocar de aba; nova tentativa automática quando a conexão volta; callbacks estáveis; identidade preservada das fileiras e do destaque; janela vertical de fileiras em todos os perfis; atualização de manifestos em paralelo e isolada; `ErrorBoundary`; barra de filtros removida da tela principal. |
| `src/components/CatalogComponents.tsx` | Janela horizontal de cartazes em todos os perfis (cresce por rolagem ou foco do controle), selo "Conteúdo em cache", estado "Tentando novamente", rotação do destaque pausada em segundo plano e configurável. |
| `src/utils/hardwareDetector.ts` | Só valores reais (`null` quando o sistema não informa). |
| `src/utils/performanceProfile.ts` (novo) | Perfis ULTRA LOW / LOW / BALANCED / HIGH com limites concretos, seleção automática e medição real de quadros. |
| `src/components/ExtremeModePanel.tsx` (novo), `SettingsModal.tsx` | Novo painel Extreme TV Box Mode. |
| `src/components/ErrorBoundary.tsx` (novo) | Tela de recuperação para erro inesperado de renderização. |
| `src/styles/app.css` | Regras `html.cs-perf-reduced` (sem blur, sombras, transições e animações), selo de cache e visual do painel. |
| `src/types/models.ts` | Campos novos opcionais em `CatalogSection` e `ExtraDescriptor`. |
| Vários (`src/**`) | Ajustes de tipagem estrita feitos na migração (acesso por colchetes, opcionais), sem mudança de comportamento. `src/utils/omitUndefined.ts` é auxiliar disso. |

Nenhuma dependência foi adicionada, removida ou atualizada. `package.json`, Capacitor, Firebase,
`firestore.rules` e os arquivos Android/iOS estão como no original.

### Perfis de desempenho

| | ULTRA LOW | LOW | BALANCED | HIGH |
| --- | --- | --- | --- | --- |
| Requisições simultâneas (total / por provedor) | 2 / 1 | 3 / 1 | 4 / 2 | 6 / 3 |
| Tempo limite por tentativa | 15 s | 12 s | 12 s | 10 s |
| Cache em memória (respostas) | 12 | 24 | 48 | 96 |
| Cache persistente (respostas) | 24 | 40 | 60 | 80 |
| Cartazes montados por vez em cada fileira | 8 | 10 | 14 | 20 |
| Títulos em memória por fileira | 40 | 60 | 120 | 200 |
| Fileiras mantidas montadas além das visíveis | 1 | 1 | 2 | 3 |
| Fileiras pedidas com antecedência | 0 | 1 | 1 | 2 |
| Destaque | 1 título, sem rotação | 3, a cada 12 s | 5, a cada 8 s | 6, a cada 6,5 s |
| Imagens no menor tamanho / efeitos reduzidos | sim | sim | não | não |

Seleção automática: usa `navigator.deviceMemory` (quando existe), número de núcleos e detecção
de TV Box pelo user agent. Depois de 5 s com o catálogo na tela, o app mede 2,5 s de quadros
reais; média ≥ 45 ms rebaixa um nível, ≥ 80 ms rebaixa dois (só no modo automático, nunca sobe
durante a sessão). O app não encerra processos, não usa root e não tenta "liberar RAM" do sistema.

### Painel Extreme TV Box Mode
Mostra: perfil atual e como foi escolhido; RAM aproximada informada pelo sistema; memória JS
usada pelo app (só Chromium/WebView Android); núcleos; estado do Cinemeta e do King Cine com a
última latência real e o último erro; itens em cache (memória e aparelho, com tamanho);
requisições ativas e em fila; tempo médio por quadro medido. O que o ambiente não fornece aparece
como "Não disponível neste aparelho" (ex.: RAM livre do sistema — nenhum app web tem acesso).
Controles: ativar/desativar, seleção automática, seleção manual, economia máxima, limpar cache,
atualizar diagnóstico (consulta os dois provedores na hora e mede os quadros).

## 3. Testes executados

| # | Teste | Resultado |
| --- | --- | --- |
| 1 | Inicialização | OK (navegador automatizado, Chromium) |
| 2 | Menu lateral | OK |
| 3 | Abertura dos catálogos | OK — início, Filmes, Séries, Animes |
| 4 | Rolagem de listas | OK — novas fileiras são pedidas ao rolar; a janela horizontal cresce |
| 5 | Troca rápida de categorias | OK — 5 trocas seguidas, termina na aba certa com cartazes |
| 6 | Carregamento de imagens | OK — cartazes carregam; em LOW, 10–30 cartazes montados no início contra 100+ antes |
| 7 | Cinemeta | OK — manifesto e 6 tipos de catálogo consultados diretamente; fileiras aparecem |
| 8 | King Cine | OK — manifesto e catálogos consultados; fileiras aparecem; painel mostra Online com latência |
| 9 | Falha de conexão | Parcial — King Cine bloqueado: as outras fileiras seguem funcionando e as do King Cine mostram o cache com o selo. O botão "Tentar novamente" numa fileira com erro e a volta da conexão (`online`) **não foram exercitados no navegador** (cobertos só por testes unitários da camada de rede) |
| 10 | Cache e recuperação | OK — cache vencido servido quando o provedor falha; cache válido não gera requisição |
| 11 | Controle remoto | OK no navegador em modo TV, 1280×720, com teclado: 13× direita, 4× baixo, OK abre o título, Voltar fecha e o foco retorna ao mesmo cartaz. **Não testado em aparelho Android TV/TV Box real** |
| 12 | TypeScript | OK — `tsc --noEmit` sem erros no projeto deste ZIP |
| 13 | Dependências | OK — `package.json` inalterado; instalação limpa |
| 14 | Build de produção | OK — `vite build` conclui (aviso de tamanho apenas para os blocos `firebase` e `hls`, já existentes) |
| 15 | Regressões | Parcial — telas de boas-vindas, convidado, perfis, início, detalhes e configurações verificadas. **Não testados:** reprodução de vídeo, login Google, sincronização em nuvem, pareamento/transmissão para TV, downloads |

Testes unitários (27, Vitest) cobrem: backoff, cache LRU, limitador de concorrência, disjuntor,
novas tentativas, 404 sem repetição, limite de tentativas, tempo limite, cache vencido, cache
válido, requisições compartilhadas, cancelamento, isolamento Cinemeta × King Cine, respostas
inválidas, redução do payload, montagem de fileiras e seleção de perfis. Eles ficam no projeto
Lovable (`src/test/`), pois o projeto original não tem Vitest.

Não foi medido consumo de RAM/CPU em TV Box real; as reduções acima são de trabalho feito pelo
app (cartazes montados, requisições, tamanho do cache), não medições de memória do aparelho.

## 4. Problemas que continuam dependendo de serviços externos

- **Kydra Web** (`kydra-addon.vercel.app`): o servidor não envia cabeçalhos CORS, então não
  carrega em navegador/WebView web. Agora falha rápido e isolado, sem atrasar os outros.
- **Proxies públicos** (`corsproxy.io` respondeu 403 nos testes; `allorigins.win` bloqueado por
  CORS): não são confiáveis como alternativa.
- **King Cine** está num endereço baseado em IP (`sslip.io`); se o IP mudar, o addon some até o
  manifesto ser trocado no código.
- **Cinemeta/FenixFlix/King Cine fora do ar**: o app mostra o cache salvo (se houver) com o
  selo "Conteúdo em cache", ou o erro com "Tentar novamente"; não há conteúdo fictício.
- **Login Google no endereço web novo** exige autorizar o domínio no Firebase.

## 5. Pendências

- Portar as mesmas correções para o app Android nativo (Kotlin), se ele for o usado na TV.
- A pasta `ios/App/App/public` contém um build antigo; rode `npm run ios:sync` para atualizar.
- Code splitting adicional (carregar `firebase` e `hls.js` sob demanda) não foi feito.
