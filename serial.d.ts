declare global {
  interface SerialInputSignals {
    dataCarrier?: boolean;
    clearToSend?: boolean;
    ringIndicator?: boolean;
    dataSetReady?: boolean;
  }

  interface SerialOutputSignals {
    dataTerminalReady?: boolean;
    requestToSend?: boolean;
  }

  interface SerialPortFilter {
    usbVendorId?: number;
    usbProductId?: number;
  }

  interface Serial {
    requestPort(options?: { filters?: SerialPortFilter[] }): Promise<SerialPort>;
    getPorts(): Promise<SerialPort[]>;
    onconnect: ((event: Event) => void) | null;
    ondisconnect: ((event: Event) => void) | null;
  }

  interface SerialPort {
    readable: ReadableStream<Uint8Array>;
    writable: WritableStream<Uint8Array>;
    onconnect: ((event: Event) => void) | null;
    ondisconnect: ((event: Event) => void) | null;
    open(options: { baudRate: number }): Promise<void>;
    close(): Promise<void>;
    getInfo(): { usbVendorId: number; usbProductId: number };
    getSignals(): Promise<SerialInputSignals>;
    setSignals(signals: SerialOutputSignals): Promise<void>;
  }

  interface Navigator {
    serial: Serial;
  }
}

export {};
