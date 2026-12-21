# Live TeslaMate readings

The [EC2 deployment](deployment.md) uses a dedicated authenticated subscription gate and a private Unix socket. The source broker still has no account-level ACL. The gate restricts access to exact topics for approved cars, blocks writes and keeps all broker traffic on the same machine. Neither the agent nor the MCP service can open an IP connection to the original broker.

For a separate deployment without this gate, omit `mqtt` until a subscription-only broker account and secure connection are available. Database history works independently. The external broker example below uses native ACLs and TLS.

## What the tools return

Use `describe_data({"source":"mqtt"})` for the signal dictionary available to the current key. Ask `vehicle_status({"carId":1,"source":"live","signals":["battery_level","plugged_in","state"]})` for selected readings or omit `signals` for the full authorized snapshot. The ID here is synthetic. The server can read only IDs configured by the operator. It never discovers cars by subscribing to wildcards.

Each result includes the snapshot time `asOf`, broker state, freshness threshold and an entry per requested signal. `receivedAt` is the time the MCP process received the message, in UTC. `ageSeconds` measures time since receipt. **The time the vehicle measured the value is unknown.** Fields can arrive independently and need not describe the same instant. `since` refers to a vehicle state transition. It does not date other fields.

| Freshness | Interpretation |
| --- | --- |
| `recent_delivery` | A non-replayed message arrived on the current subscription within the threshold. Source data can still be older. |
| `retained_age_unknown` | The broker replayed a stored value. Even an age of zero gives no evidence the car is currently online. |
| `stale` | The delivery is too old, the receipt clock moved backward, or the broker disconnected. |
| `cleared` | TeslaMate sent an empty payload or the legacy no-route marker. The value is null. |
| `missing` | No accepted message is available for this subscription. |
| `invalid` | A malformed, oversized or suspicious payload replaced any older reading. Only a null value is returned. |

Broker states are `disabled`, `disconnected`, `subscribing`, `subscribed` and `subscription_failed`. A rejected subscription disables that car's snapshot. Some ACLs silently filter deliveries, so a successful subscription alone cannot establish signal availability. Reconnecting discards the old cache before accepting a new snapshot. A late replay cannot overwrite a newer delivery on the same connection. Without a source sequence number or measurement timestamp, two delayed non-retained messages cannot reliably be reordered.

## Signal inventory

TeslaMate **4.5.0** publishes **81** vehicle topics under `teslamate/cars/{carId}/{signal}`, or `teslamate/{namespace}/cars/{carId}/{signal}` when a namespace is set. The [pinned publisher](https://github.com/teslamate-org/teslamate/blob/v4.5.0/elixir/lib/teslamate/mqtt/pubsub/vehicle_subscriber.ex) defines 73 direct signals and eight computed topics. This includes `climate_keeper_mode` and `software_update`, both absent from the [integration table](https://docs.teslamate.org/docs/integrations/mqtt/). All 81 are mapped in the [typed dictionary](../src/live.ts).

Every row requires `live`. The first 68 signals need only this scope. Treat it as sensitive because it includes security, occupancy and activity. The last 13 require an additional scope.

| Subject or extra scope | Signal names | Type or units |
| --- | --- | --- |
| Configuration | `model`, `trim_badging`, `exterior_color`, `wheel_type`, `spoiler_type` | Text |
| Status | `state`, `shift_state`, `charging_state`, `climate_keeper_mode`, `sun_roof_state` | Text |
| Time | `since`, `scheduled_charging_start_time` | ISO 8601 UTC |
| Software | `version`, `update_version`, `software_update` | Two strings and an object containing `installed_version` and `latest_version` |
| Progress and levels | `download_perc`, `install_perc`, `battery_level`, `usable_battery_level`, `charge_limit_soc`, `sun_roof_percent_open` | % |
| Range and distance | `odometer`, `est_battery_range_km`, `rated_battery_range_km`, `ideal_battery_range_km` | km |
| Driving | `speed`, `power` | km/h, kW |
| Climate | `inside_temp`, `outside_temp` | °C |
| Charging | `charge_energy_added`, `charger_power`, `charger_voltage`, `charger_phases`, `time_to_full_charge` | kWh, kW, V, phase count, h |
| Current | `charger_actual_current`, `charge_current_request`, `charge_current_request_max` | A |
| Tire pressure | `tpms_pressure_fl`, `tpms_pressure_fr`, `tpms_pressure_rl`, `tpms_pressure_rr` | bar |
| Display | `center_display_state` | Numeric code |
| Vehicle flags | `update_available`, `service_mode`, `locked`, `sentry_mode`, `is_user_present`, `sun_roof_installed`, `is_climate_on`, `is_preconditioning`, `plugged_in`, `charge_port_door_open` | Boolean |
| Openings | `trunk_open`, `frunk_open`, `windows_open`, `doors_open`, `driver_front_window_open`, `driver_rear_window_open`, `passenger_front_window_open`, `passenger_rear_window_open`, `driver_front_door_open`, `driver_rear_door_open`, `passenger_front_door_open`, `passenger_rear_door_open` | Boolean |
| Tire warnings | `tpms_soft_warning_fl`, `tpms_soft_warning_fr`, `tpms_soft_warning_rl`, `tpms_soft_warning_rr` | Boolean |
| `identifiers` | `display_name`, `vin` | Text |
| `operations` | `healthy` | Boolean, vehicle logger health |
| `location` | `geofence`, `heading`, `elevation` | Text, degrees, m |
| `location` | `location`, `latitude`, `longitude` | Latitude and longitude in degrees, object and legacy scalars |
| `location` | `active_route`, `active_route_destination`, `active_route_latitude`, `active_route_longitude` | Object, legacy destination string and coordinates in degrees |

- `active_route` contains `destination`, `energy_at_arrival` (%), `miles_to_arrival` (mi), `minutes_to_arrival` (min), `traffic_minutes_delay` (min), `location.latitude` and `location.longitude` (degrees) and a null `error`. When navigation is inactive the object contains only a fixed error string. Missing numeric members can be null.
- The [4.5.0 Home Assistant mapping](https://github.com/teslamate-org/teslamate/blob/v4.5.0/elixir/lib/teslamate/mqtt/pubsub/home_assistant.ex) specifies kW for battery power. The integration page says watts. The server reports the original numeric value in kW, with discharge positive and charging negative. It does no rescaling.
- TeslaMate generally sends changes and retains the latest values. Only `healthy` is sent without retention on each summary. A car can remain unchanged or offline for a long time. Removed cars can leave retained entries behind. Restrict configured IDs and revoke access to old IDs.
- The [summary](https://github.com/teslamate-org/teslamate/blob/v4.5.0/elixir/lib/teslamate/vehicles/vehicle/summary.ex) field `update_status` has no standalone vehicle topic. Home Assistant discovery messages under `{discovery_prefix}/device/{node}/config` describe entities and may contain deployment URLs and duplicate identifiers. Legacy discovery topics are cleared during migration. Neither carries additional vehicle measurements. No configuration, broker administration or command topics are subscribed.

## Optional broker setup

The following fragment belongs in the server's private, owner-readable configuration once permission is granted. The example host is deliberately invalid. Replace the password with a randomly generated MQTT-only secret of 20 to 1024 characters. Never copy broker credentials into a bot, tool call or client profile.

```json
{
  "mqtt": {
    "host": "broker.example.invalid",
    "port": 8883,
    "username": "tmcp_reader",
    "password": "<replace with a generated secret>",
    "carIds": [1],
    "staleAfterSeconds": 120
  }
}
```

Use a private MQTT 5 listener with verified TLS 1.2 or later. Set `ca` to the PEM text of a private CA if needed. Hostname verification stays on. Omit `namespace` unless TeslaMate uses one. It is a single topic level of at most 64 characters. Set one to 32 unique positive car IDs. The freshness threshold defaults to 120 seconds and can range from 1 to 86400. Plaintext is accepted only with explicit `"tls": false` on literal `127.0.0.1` or `::1`, for a trusted local endpoint such as an encrypted tunnel. Authentication is still required. Leave `DEBUG`, `NODE_DEBUG` and `MQTTJS_SOCKS_PROXY` unset.

For an approved broker deployment, disable anonymous access and assign a separate subscription-only identity with a unique password. Keep the TeslaMate publisher identity separate. Check the [Mosquitto authentication and ACL rules](https://mosquitto.org/man/mosquitto-conf-5.html) for the installed version. Broad pattern grants can add permissions to every user. Verify that the reader has no publish rights or unrelated reads. An MQTT client cannot prove its own lack of write privileges without a broker-side policy check. This reader never attempts a write.

Generate the proposed Mosquitto ACL block offline from the dictionary. Adjust the synthetic ID and optional namespace to match the approved configuration. This prints only a draft and contacts no broker. Preserve existing accounts and their policies when reviewing the draft.

```sh
node --input-type=module <<'NODE'
import { liveCatalog } from './src/live.ts'
const signals = liveCatalog(['live', 'location', 'identifiers', 'operations'])
const namespace = ''
console.log('user tmcp_reader')
for (const id of [1]) {
  const prefix = ['teslamate', namespace, 'cars', id].filter(Boolean).join('/')
  for (const name of Object.keys(signals)) console.log('topic read ' + prefix + '/' + name)
}
NODE
```

Revoke the reader in the broker ACL and disconnect its session to disable future deliveries. Remove the private configuration block and restart the process to clear cached values. To rotate, provision a new read-only account, replace the private configuration, restart, verify and retire the old account. MCP client key rotation is independent.

## Verification and limits

Run `node --test test/live.test.ts` with development dependencies installed. It starts a loopback-only synthetic broker and checks the exact subscription list, denial handling, per-key filtering, malformed values, stale readings and absence of outbound publishes. To also compare all signal names against a local checkout of the official 4.5.0 source, run the following from this project.

```sh
TESLAMATE_SOURCE=/path/to/teslamate-4.5.0 node --test test/live.test.ts
```

The subscriber requests a clean session with QoS 0, replay enabled and Retain As Published disabled, following [MQTT 5 subscription semantics](https://docs.oasis-open.org/mqtt/mqtt/v5.0/os/mqtt-v5.0-os.html). It advertises an 8192-byte packet limit and validates payloads up to 4096 bytes, with text fields capped at 512 characters and strict nested schemas. Configure a broker-side packet cap as well. Only the most recent delivery per permitted topic is kept in memory. There is no missed-message backfill, historical MQTT archive, vehicle wake, Fleet request or publish operation.
