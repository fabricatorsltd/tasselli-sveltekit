<script lang="ts">
  import { onMount } from 'svelte';
  import { HubConnectionBuilder, LogLevel } from '@microsoft/signalr';
  import { createClient } from '@tasselli/sveltekit-presentation/client';
  import { realtimeConnectionOptions } from '@tasselli/sveltekit-presentation/realtime-client';

  // The realtime client as a product wires it, for the browser tests: every event lands in `events`.
  let events: string[] = $state([]);
  const note = (value: string) => (events = [...events, value]);

  onMount(() => {
    const client = createClient();
    const options = realtimeConnectionOptions('notices', {
      prepare: async (body) => {
        note(body.verify ? 'prepare-verify' : 'prepare');
        return client.prepareRealtime(body);
      },
      onSignedOut: () => note('signed-out'),
      onReconnected: () => note('reconnected'),
    });
    const connection = new HubConnectionBuilder().withUrl(options.url, options).withAutomaticReconnect([0, 500, 1000]).configureLogging(LogLevel.None).build();
    options.attach(connection);
    connection.on('changed', (notice: { type: string }) => note(`changed:${notice.type}`));
    connection.onreconnecting(() => note('reconnecting'));
    connection.onclose(() => note('closed'));
    connection
      .start()
      .then(async () => {
        note('connected');
        note(await connection.invoke<string>('Echo', 'hi'));
      })
      .catch(() => note('start-failed'));
    return () => void options.stop();
  });
</script>

<output data-testid="events">{events.join(' ')}</output>
