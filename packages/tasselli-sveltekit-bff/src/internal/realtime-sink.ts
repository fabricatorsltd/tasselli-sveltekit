// The hand-off between the Node server wrapper (/node-server, loaded outside the SvelteKit bundle) and the realtime
// handle inside it. They share no module instance, only these values on the request object.

/** The sink protocol version; the wrapper exits when the bundled handle speaks another. */
export const realtimeSinkVersion = 1;
/** Where the wrapper puts its sink on `platform.req`. */
export const realtimeSinkKey: unique symbol = Symbol.for('tasselli.realtime.upgrade') as never;
