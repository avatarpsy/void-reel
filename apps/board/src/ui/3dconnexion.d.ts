/** 3Dconnexion's web client ships no types; this is the part the board uses. */
declare module '@3dconnexion/3dconnexionjs' {
  export class _3Dconnexion {
    constructor(client: object);
    connected: boolean;
    /** Starts the connection; the client's onConnect runs when the driver answers. */
    connect(): number;
    create3dmouse(view: Window | HTMLElement, appName: string, options?: number): void;
    delete3dmouse(): void;
    /** Tell the driver this app is (or is not) the one the 3D mouse drives. */
    focus(): void;
    blur(): void;
  }
}
