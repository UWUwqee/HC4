import React, { useEffect, useRef, useState } from 'react';
import { CalendarDays, Camera, CameraOff, Clock3 } from 'lucide-react';
import jsQR from 'jsqr';

interface AppointmentQrDetails {
  referenceCode: string;
  patientName: string;
  serviceName: string;
  zone: string;
  appointmentDate: string;
  appointmentTime: string;
}

function parseAppointmentQr(value: string): AppointmentQrDetails | null {
  const fields = new Map<string, string>();
  try {
    const url = new URL(value);
    for (const key of ['appointment_reference', 'patient', 'service', 'zone', 'date', 'time']) {
      const fieldValue = url.searchParams.get(key);
      if (fieldValue !== null) fields.set(key, fieldValue.trim());
    }
  } catch {
    for (const line of value.split(/\r?\n/)) {
      const separator = line.indexOf(':');
      if (separator < 0) continue;
      fields.set(line.slice(0, separator).trim().toLowerCase(), line.slice(separator + 1).trim());
    }
  }
  const referenceCode = fields.get('appointment_reference') ?? fields.get('appointment reference') ?? '';
  const appointmentDate = fields.get('date') ?? '';
  const appointmentTime = fields.get('time') ?? '';
  if (!/^MFHC-[A-F0-9]{8}$/.test(referenceCode) || !appointmentDate || !appointmentTime) return null;
  return {
    referenceCode,
    patientName: fields.get('patient') ?? '',
    serviceName: fields.get('service') ?? '',
    zone: fields.get('zone') ?? '',
    appointmentDate,
    appointmentTime,
  };
}

export const OfflineAppointmentScanner: React.FC = () => {
  const videoRef = useRef<HTMLVideoElement>(null);
  const streamRef = useRef<MediaStream | null>(null);
  const canvasRef = useRef<HTMLCanvasElement | null>(null);
  const invalidQrErrorShown = useRef(false);
  const frameRef = useRef<number | null>(null);
  const [stream, setStream] = useState<MediaStream | null>(null);
  const [appointment, setAppointment] = useState<AppointmentQrDetails | null>(
    () => parseAppointmentQr(window.location.href),
  );
  const [error, setError] = useState('');

  useEffect(() => {
    if (!stream) return undefined;
    const video = videoRef.current;
    if (!video) return undefined;
    video.srcObject = stream;
    const canvas = canvasRef.current ?? document.createElement('canvas');
    canvasRef.current = canvas;
    let active = true;
    const scanFrame = () => {
      if (!active || video.readyState < HTMLMediaElement.HAVE_ENOUGH_DATA) {
        if (active) frameRef.current = window.requestAnimationFrame(scanFrame);
        return;
      }
      const scale = Math.min(1, 720 / video.videoWidth);
      canvas.width = Math.round(video.videoWidth * scale);
      canvas.height = Math.round(video.videoHeight * scale);
      const context = canvas.getContext('2d', { willReadFrequently: true });
      if (!context || canvas.width === 0 || canvas.height === 0) {
        frameRef.current = window.requestAnimationFrame(scanFrame);
        return;
      }
      context.drawImage(video, 0, 0, canvas.width, canvas.height);
      const code = jsQR(context.getImageData(0, 0, canvas.width, canvas.height).data, canvas.width, canvas.height, { inversionAttempts: 'attemptBoth' });
      if (code) {
        const details = parseAppointmentQr(code.data);
        if (details) {
          setAppointment(details);
          setStream(null);
          setError('');
          return;
        }
        if (!invalidQrErrorShown.current) {
          setError('That QR code is not an appointment confirmation. Keep scanning or try another code.');
          invalidQrErrorShown.current = true;
        }
      }
      frameRef.current = window.requestAnimationFrame(scanFrame);
    };
    void video.play().then(() => {
      if (active) frameRef.current = window.requestAnimationFrame(scanFrame);
    }).catch(() => {
      if (active) setError('The camera preview could not start. Allow camera access and try again.');
    });
    return () => {
      active = false;
      if (frameRef.current !== null) window.cancelAnimationFrame(frameRef.current);
      stream.getTracks().forEach((track) => track.stop());
      if (video.srcObject === stream) video.srcObject = null;
      if (streamRef.current === stream) streamRef.current = null;
    };
  }, [stream]);

  const startScanning = async () => {
    setError('');
    setAppointment(null);
    invalidQrErrorShown.current = false;
    if (!navigator.mediaDevices?.getUserMedia) {
      setError('Camera scanning is not available in this browser. Open this scanner in a supported browser while online first.');
      return;
    }
    try {
      const cameraStream = await navigator.mediaDevices.getUserMedia({
        audio: false,
        video: { facingMode: { ideal: 'environment' } },
      });
      streamRef.current = cameraStream;
      setStream(cameraStream);
    } catch (caught) {
      setError(caught instanceof Error && caught.name === 'NotAllowedError'
        ? 'Camera access was denied. Allow camera access in your browser settings, then try again.'
        : 'The camera could not be opened. Check camera permission and try again.');
    }
  };

  const stopScanning = () => {
    setStream(null);
    streamRef.current?.getTracks().forEach((track) => track.stop());
    streamRef.current = null;
  };

  return (
    <main className="min-h-screen bg-[#f3f7f4] px-4 py-8 text-[#17312e] sm:py-12">
      <section className="mx-auto max-w-xl">
        {!appointment && (
          <header className="mb-6 text-center">
            <p className="text-xs font-bold uppercase tracking-[0.16em] text-[#17645c]">Delfin Salonga Health Center</p>
            <h1 className="mt-2 text-2xl font-bold text-[#0f4d3c]">Offline appointment scanner</h1>
            <p className="mt-2 text-sm text-[#66736f]">Scan a clinic appointment QR to display its details on this device. No internet connection is needed.</p>
          </header>
        )}
        {appointment ? (
          <article className="appointment-print-card border border-[#dce7e1] bg-white p-6 text-center shadow-sm sm:p-8">
            <p className="text-xs font-bold uppercase tracking-[0.16em] text-[#17645c]">Delfin Salonga Health Center</p>
            <h2 className="mt-2 text-2xl font-bold text-[#17312e]">Appointment confirmation</h2>
            <p className="mt-5 text-xs font-bold uppercase tracking-wide text-[#66736f]">Reference number</p>
            <p className="mt-1 break-all font-mono text-2xl font-extrabold text-[#0f4d3c]">{appointment.referenceCode}</p>
            <dl className="my-5 grid gap-3 border-y border-[#dce7e1] py-4 text-left sm:grid-cols-2">
              <div><dt className="text-xs font-bold uppercase text-[#66736f]">Patient</dt><dd className="mt-1 font-semibold">{appointment.patientName || 'Not provided'}</dd></div>
              <div><dt className="text-xs font-bold uppercase text-[#66736f]">Service</dt><dd className="mt-1 font-semibold">{appointment.serviceName || 'Not provided'}</dd></div>
              <div><dt className="text-xs font-bold uppercase text-[#66736f]">Barangay</dt><dd className="mt-1 font-semibold">{appointment.zone || 'Not provided'}</dd></div>
              <div><dt className="flex items-center gap-1 text-xs font-bold uppercase text-[#66736f]"><CalendarDays className="h-3.5 w-3.5" />Appointment date</dt><dd className="mt-1 font-semibold">{appointment.appointmentDate}</dd></div>
              <div><dt className="flex items-center gap-1 text-xs font-bold uppercase text-[#66736f]"><Clock3 className="h-3.5 w-3.5" />Appointment time</dt><dd className="mt-1 font-semibold">{appointment.appointmentTime}</dd></div>
            </dl>
          </article>
        ) : (
          <section className="overflow-hidden border border-[#dce7e1] bg-white shadow-sm">
            <div className="relative aspect-[4/3] bg-[#10231e]">
              {stream ? (
                <video ref={videoRef} autoPlay muted playsInline aria-label="Camera view for scanning appointment QR codes" className="h-full w-full object-cover" />
              ) : (
                <div className="flex h-full flex-col items-center justify-center gap-3 text-white/80">
                  <Camera className="h-12 w-12" aria-hidden="true" />
                  <p className="text-sm">Camera preview will appear here</p>
                </div>
              )}
              {stream && <div aria-hidden="true" className="pointer-events-none absolute inset-[15%] border-2 border-white/80 shadow-[0_0_0_999px_rgba(0,0,0,0.2)]" />}
            </div>
            <div className="space-y-4 p-5">
              <p className="text-sm text-[#66736f]">Point the camera at the printed appointment QR code.</p>
              {error && <p role="alert" className="border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">{error}</p>}
              <div className="flex flex-wrap gap-3">
                {!stream ? (
                  <button type="button" onClick={() => void startScanning()} className="inline-flex min-h-11 items-center gap-2 bg-[#0f4d3c] px-4 py-2 text-sm font-bold text-white hover:bg-[#17645c]">
                    <Camera className="h-4 w-4" />Start camera
                  </button>
                ) : (
                  <button type="button" onClick={stopScanning} className="inline-flex min-h-11 items-center gap-2 border border-[#dce7e1] px-4 py-2 text-sm font-bold text-[#52635b] hover:bg-[#f2f7f4]">
                    <CameraOff className="h-4 w-4" />Stop camera
                  </button>
                )}
              </div>
            </div>
          </section>
        )}
        {!appointment && (
          <p className="no-print mt-5 text-center text-xs leading-relaxed text-[#66736f]">
            For offline use, add this scanner to your home screen while connected to the internet, and open it once before going offline.
          </p>
        )}
      </section>
    </main>
  );
};
