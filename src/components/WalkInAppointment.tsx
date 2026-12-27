import React, { FormEvent, useEffect, useState } from 'react';
import { useAuth } from '@clerk/react';
import { Download, Printer } from 'lucide-react';
import {
  APPOINTMENT_TIME_SLOTS,
  formatAppointmentTime,
  getEarliestAppointmentDate,
  getLatestAppointmentDate,
  isAppointmentTimeAvailable,
} from '../appointmentSchedule';
import { ServiceDetail } from '../types';
import { COVERAGE_AREAS } from '../data/delfinSalongaClinicInfo';

interface WalkInForm {
  patientName: string;
  age: string;
  phone: string;
  address: string;
  chiefComplaint: string;
  guardianName: string;
  guardianRelationship: string;
  zone: string;
  serviceId: string;
  preferredDate: string;
  preferredTime: string;
}

interface WalkInConfirmation {
  referenceCode: string;
  patientName: string;
  serviceName: string;
  zone: string;
  preferredDate: string;
  preferredTime: string;
}

const initialForm = (): WalkInForm => {
  const preferredDate = getEarliestAppointmentDate();
  return {
    patientName: '',
    age: '',
    phone: '',
    address: '',
    chiefComplaint: '',
    guardianName: '',
    guardianRelationship: 'Parent',
    zone: '',
    serviceId: '',
    preferredDate,
    preferredTime: APPOINTMENT_TIME_SLOTS.find((time) => isAppointmentTimeAvailable(preferredDate, time))
      ?? APPOINTMENT_TIME_SLOTS[0],
  };
};

function formatAppointmentDate(value: string) {
  return new Intl.DateTimeFormat('en-US', {
    timeZone: 'Asia/Manila',
    dateStyle: 'full',
  }).format(new Date(`${value}T12:00:00+08:00`));
}

function getQrPayload(confirmation: WalkInConfirmation) {
  const appointmentUrl = new URL('/', window.location.origin);
  appointmentUrl.searchParams.set('offline-scan', '1');
  appointmentUrl.searchParams.set('appointment_reference', confirmation.referenceCode);
  appointmentUrl.searchParams.set('patient', confirmation.patientName);
  appointmentUrl.searchParams.set('service', confirmation.serviceName);
  appointmentUrl.searchParams.set('zone', confirmation.zone);
  appointmentUrl.searchParams.set('date', formatAppointmentDate(confirmation.preferredDate));
  appointmentUrl.searchParams.set('time', formatAppointmentTime(confirmation.preferredTime));
  return appointmentUrl.toString();
}

export const WalkInAppointment: React.FC<{ onCreated: () => void }> = ({ onCreated }) => {
  const { getToken } = useAuth();
  const [form, setForm] = useState<WalkInForm>(initialForm);
  const [services, setServices] = useState<ServiceDetail[]>([]);
  const [servicesLoading, setServicesLoading] = useState(true);
  const [servicesError, setServicesError] = useState('');
  const [saving, setSaving] = useState(false);
  const [error, setError] = useState('');
  const [confirmation, setConfirmation] = useState<WalkInConfirmation | null>(null);
  const [qrImage, setQrImage] = useState('');

  useEffect(() => {
    const controller = new AbortController();
    void fetch('/api/content', { signal: controller.signal })
      .then(async (response) => {
        if (!response.ok) throw new Error('Available appointment services could not be loaded.');
        return response.json() as Promise<{ services?: ServiceDetail[] }>;
      })
      .then((content) => {
        const availableServices = content.services ?? [];
        setServices(availableServices);
        setForm((current) => ({ ...current, serviceId: current.serviceId || availableServices[0]?.id || '' }));
      })
      .catch((caught) => {
        if (caught instanceof DOMException && caught.name === 'AbortError') return;
        setServicesError(caught instanceof Error ? caught.message : 'Available appointment services could not be loaded.');
      })
      .finally(() => setServicesLoading(false));
    return () => controller.abort();
  }, []);

  useEffect(() => {
    if (!confirmation) {
      setQrImage('');
      return;
    }
    let active = true;
    void import('qrcode').then(({ default: QRCode }) => QRCode.toDataURL(getQrPayload(confirmation), {
      errorCorrectionLevel: 'M',
      margin: 2,
      width: 320,
    })).then((image) => {
      if (active) setQrImage(image);
    }).catch((caught: unknown) => {
      if (active) setError(caught instanceof Error ? `QR code could not be generated: ${caught.message}` : 'QR code could not be generated.');
    });
    return () => { active = false; };
  }, [confirmation]);

  const availableTimeSlots = APPOINTMENT_TIME_SLOTS
    .filter((time) => isAppointmentTimeAvailable(form.preferredDate, time));

  const updateForm = (key: keyof WalkInForm, value: string) => {
    setForm((current) => ({ ...current, [key]: value }));
  };

  const submitBooking = async (event: FormEvent<HTMLFormElement>) => {
    event.preventDefault();
    setError('');
    setSaving(true);
    try {
      const token = await getToken();
      if (!token) throw new Error('Sign in to continue.');
      const response = await fetch('/api/admin', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json', Authorization: `Bearer ${token}` },
        body: JSON.stringify({ action: 'create_walk_in_appointment', ...form, age: Number(form.age) }),
      });
      const result = await response.json() as WalkInConfirmation & { error?: string };
      if (!response.ok) throw new Error(result.error || 'The walk-in appointment could not be created.');
      setConfirmation({
        referenceCode: result.referenceCode,
        patientName: result.patientName,
        serviceName: result.serviceName,
        zone: result.zone,
        preferredDate: result.preferredDate,
        preferredTime: result.preferredTime,
      });
      onCreated();
    } catch (caught) {
      setError(caught instanceof Error ? caught.message : 'The walk-in appointment could not be created.');
    } finally {
      setSaving(false);
    }
  };

  const startAnotherBooking = () => {
    setConfirmation(null);
    setForm(initialForm());
    setError('');
  };

  return (
    <section className="mx-auto max-w-4xl rounded-md border border-[#dce7e1] bg-white p-5 shadow-sm sm:p-8">
      {confirmation ? (
        <div className="space-y-5">
          <div className="no-print">
            <p className="text-xs font-bold uppercase tracking-wide text-emerald-800">Appointment confirmed</p>
            <h2 className="mt-1 text-xl font-bold">Walk-in booking complete</h2>
            <p className="mt-1 text-sm text-[#66736f]">Print this appointment card or download the offline-ready QR code for the patient.</p>
            {error && <p role="alert" className="mt-3 text-sm text-rose-800">{error}</p>}
          </div>
          <article className="appointment-print-card mx-auto max-w-xl border-2 border-[#17645c] bg-white p-6 text-center sm:p-8">
            <p className="text-xs font-bold uppercase tracking-[0.16em] text-[#17645c]">Delfin Salonga Health Center</p>
            <h2 className="mt-2 text-2xl font-bold text-[#17312e]">Appointment confirmation</h2>
            <p className="mt-5 text-xs font-bold uppercase tracking-wide text-[#66736f]">Reference number</p>
            <p className="mt-1 break-all font-mono text-2xl font-extrabold text-[#0f4d3c]">{confirmation.referenceCode}</p>
            <div className="my-5 grid gap-3 border-y border-[#dce7e1] py-4 text-left sm:grid-cols-2">
              <div><p className="text-xs font-bold uppercase text-[#66736f]">Patient</p><p className="mt-1 font-semibold">{confirmation.patientName}</p></div>
              <div><p className="text-xs font-bold uppercase text-[#66736f]">Service</p><p className="mt-1 font-semibold">{confirmation.serviceName}</p></div>
              <div><p className="text-xs font-bold uppercase text-[#66736f]">Barangay</p><p className="mt-1 font-semibold">{confirmation.zone}</p></div>
              <div><p className="text-xs font-bold uppercase text-[#66736f]">Appointment date</p><p className="mt-1 font-semibold">{formatAppointmentDate(confirmation.preferredDate)}</p></div>
              <div><p className="text-xs font-bold uppercase text-[#66736f]">Appointment time</p><p className="mt-1 font-semibold">{formatAppointmentTime(confirmation.preferredTime)}</p></div>
            </div>
            {qrImage ? (
              <img src={qrImage} alt={`QR code for appointment ${confirmation.referenceCode}, ${confirmation.preferredDate} at ${formatAppointmentTime(confirmation.preferredTime)}`} className="mx-auto h-56 w-56" />
            ) : (
              <p role="status" className="py-12 text-sm text-[#66736f]">Preparing QR code...</p>
            )}
            <p className="mt-3 text-xs text-[#66736f]">Scan and open this link to see the appointment card. It works offline after the scanner is installed and opened once online.</p>
          </article>
          <div className="no-print flex flex-wrap justify-center gap-3">
            <button type="button" onClick={() => window.print()} className="inline-flex min-h-11 items-center gap-2 bg-[#0f4d3c] px-4 py-2 text-sm font-bold text-white hover:bg-[#17645c]">
              <Printer className="h-4 w-4" />Print / Save as PDF
            </button>
            <a href={qrImage || undefined} download={`${confirmation.referenceCode}-appointment-qr.png`} aria-disabled={!qrImage}
              className={`inline-flex min-h-11 items-center gap-2 border border-[#dce7e1] px-4 py-2 text-sm font-bold text-[#0f4d3c] hover:bg-[#f2f7f4] ${qrImage ? '' : 'pointer-events-none opacity-50'}`}>
              <Download className="h-4 w-4" />Download QR code
            </a>
            <button type="button" onClick={startAnotherBooking} className="min-h-11 border border-[#dce7e1] px-4 py-2 text-sm font-bold text-[#52635b] hover:bg-[#f2f7f4]">Create another booking</button>
          </div>
        </div>
      ) : (
        <>
          <div className="mb-6">
            <p className="text-xs font-bold uppercase tracking-wide text-[#17645c]">For patients booking in person</p>
            <h2 className="mt-1 text-xl font-bold">Create a walk-in appointment</h2>
            <p className="mt-1 text-sm text-[#66736f]">Enter the patient’s details and preferred slot. A phone number is optional.</p>
          </div>
          {servicesError && <p role="alert" className="mb-4 border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">{servicesError}</p>}
          <form onSubmit={submitBooking} className="space-y-5">
            <div className="grid gap-4 sm:grid-cols-2">
              <label className="text-sm font-semibold">Patient full name
                <input required minLength={2} maxLength={120} value={form.patientName} onChange={(event) => updateForm('patientName', event.target.value)} className="mt-1 block min-h-11 w-full border border-[#d9e1dc] px-3 text-sm font-normal" />
              </label>
              <label className="text-sm font-semibold">Age
                <input required type="number" min={0} max={110} step={1} value={form.age} onChange={(event) => updateForm('age', event.target.value)} className="mt-1 block min-h-11 w-full border border-[#d9e1dc] px-3 text-sm font-normal" />
              </label>
              <label className="text-sm font-semibold">Contact number <span className="font-normal text-[#66736f]">(optional)</span>
                <input type="tel" inputMode="tel" maxLength={32} pattern="(\+639\d{9})?" placeholder="+639XXXXXXXXX" value={form.phone} onChange={(event) => updateForm('phone', event.target.value)} className="mt-1 block min-h-11 w-full border border-[#d9e1dc] px-3 text-sm font-normal" />
                <span className="mt-1 block text-xs font-normal text-[#66736f]">Leave blank if the patient does not have a phone.</span>
              </label>
              <label className="text-sm font-semibold">Barangay
                <select required value={form.zone} onChange={(event) => updateForm('zone', event.target.value)} className="mt-1 block min-h-11 w-full border border-[#d9e1dc] bg-white px-3 text-sm font-normal">
                  <option value="">Select a barangay</option>
                  {COVERAGE_AREAS.map((zone) => <option key={zone} value={zone}>{zone}</option>)}
                </select>
              </label>
              {Number(form.age) <= 17 && form.age !== '' && (
                <>
                  <label className="text-sm font-semibold">Parent / guardian name
                    <input required minLength={2} maxLength={120} value={form.guardianName} onChange={(event) => updateForm('guardianName', event.target.value)} className="mt-1 block min-h-11 w-full border border-[#d9e1dc] px-3 text-sm font-normal" />
                  </label>
                  <label className="text-sm font-semibold">Guardian relationship
                    <select required value={form.guardianRelationship} onChange={(event) => updateForm('guardianRelationship', event.target.value)} className="mt-1 block min-h-11 w-full border border-[#d9e1dc] bg-white px-3 text-sm font-normal">
                      {['Parent', 'Legal guardian', 'Other guardian'].map((relationship) => <option key={relationship}>{relationship}</option>)}
                    </select>
                  </label>
                </>
              )}
              <label className="text-sm font-semibold sm:col-span-2">Address <span className="font-normal text-[#66736f]">(optional)</span>
                <input maxLength={250} value={form.address} onChange={(event) => updateForm('address', event.target.value)} className="mt-1 block min-h-11 w-full border border-[#d9e1dc] px-3 text-sm font-normal" />
              </label>
              <label className="text-sm font-semibold sm:col-span-2">Reason for appointment
                <textarea required minLength={2} maxLength={2000} rows={3} value={form.chiefComplaint} onChange={(event) => updateForm('chiefComplaint', event.target.value)} className="mt-1 block w-full border border-[#d9e1dc] px-3 py-2 text-sm font-normal" />
              </label>
            </div>
            <div className="grid gap-4 border-t border-[#edf1ee] pt-5 sm:grid-cols-3">
              <label className="text-sm font-semibold">Service
                <select required disabled={servicesLoading || services.length === 0} value={form.serviceId} onChange={(event) => updateForm('serviceId', event.target.value)} className="mt-1 block min-h-11 w-full border border-[#d9e1dc] bg-white px-3 text-sm font-normal disabled:bg-[#f2f7f4]">
                  {services.length === 0 && <option value="">{servicesLoading ? 'Loading services...' : 'No services available'}</option>}
                  {services.map((service) => <option key={service.id} value={service.id}>{service.title}</option>)}
                </select>
              </label>
              <label className="text-sm font-semibold">Appointment date
                <input required type="date" min={getEarliestAppointmentDate()} max={getLatestAppointmentDate()} value={form.preferredDate} onChange={(event) => {
                  const preferredDate = event.target.value;
                  const preferredTime = APPOINTMENT_TIME_SLOTS.find((time) => isAppointmentTimeAvailable(preferredDate, time));
                  setForm((current) => ({ ...current, preferredDate, preferredTime: preferredTime ?? current.preferredTime }));
                }} className="mt-1 block min-h-11 w-full border border-[#d9e1dc] px-3 text-sm font-normal" />
              </label>
              <label className="text-sm font-semibold">Appointment time
                <select required disabled={availableTimeSlots.length === 0} value={form.preferredTime} onChange={(event) => updateForm('preferredTime', event.target.value)} className="mt-1 block min-h-11 w-full border border-[#d9e1dc] bg-white px-3 text-sm font-normal disabled:bg-[#f2f7f4]">
                  {availableTimeSlots.length === 0
                    ? <option value="">No appointment times available</option>
                    : availableTimeSlots.map((time) => <option key={time} value={time}>{formatAppointmentTime(time)}</option>)}
                </select>
              </label>
            </div>
            {error && <p role="alert" className="border border-rose-200 bg-rose-50 p-3 text-sm text-rose-800">{error}</p>}
            <button type="submit" disabled={saving || servicesLoading || services.length === 0 || availableTimeSlots.length === 0} className="min-h-11 bg-[#0f4d3c] px-5 py-2.5 text-sm font-bold text-white hover:bg-[#17645c] disabled:cursor-not-allowed disabled:opacity-60">
              {saving ? 'Creating appointment...' : 'Create appointment and QR confirmation'}
            </button>
          </form>
        </>
      )}
    </section>
  );
};
