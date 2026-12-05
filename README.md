# Funchal em tempo real

- **Horários do Funchal (ao vivo):** continua a vir da API, como antes.
- **CAM e Rodoeste (Rede SIGA):** vêm do GTFS em `data/`. Não têm GPS: os autocarros aparecem com a posição estimada pelo horário (contorno tracejado, "pelo horário").
- **Horários do Funchal (GTFS):** servem de reserva. Se a API do HF falhar, as linhas do HF passam a mostrar posições pelo horário em vez de ficarem vazias.

## Atualizar os horários (quando saírem GTFS novos)
Cada feed numa pasta própria, com os nomes normais (`agency.txt`, `routes.txt`, `trips.txt`, `stop_times.txt`, `stops.txt`, `shapes.txt`, `calendar_dates.txt`, `feed_info.txt`):

    node tools/build-gtfs.js pasta-hf pasta-siga data

Do feed SIGA só entram a CAM (agency 3) e a Rodoeste (agency 2); a agency 1 é o próprio HF.
Depois é só publicar de novo (`data/` vai junto com o site, cerca de 4 MB).

## Correr
- Node: `node server.js` (lê `data/` do disco)
- Cloudflare Pages: `_worker.js` lê `data/` pelos ficheiros estáticos (ASSETS)
