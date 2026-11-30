import { useRef, useState } from "react";
import { createFileRoute, Link, useNavigate } from "@tanstack/react-router";
import {
  Ban,
  CheckCircle2,
  ChevronDown,
  Download,
  Eye,
  Mail,
  RefreshCw,
  Send,
  Trash2,
} from "lucide-react";
import { toast } from "sonner";
import { AppShell } from "@/components/AppShell";
import { PdfPreview } from "@/components/PdfPreview";
import { BookingPanel } from "@/components/BookingPanel";
import { DeleteDraftInvoiceDialog } from "@/components/DeleteDraftInvoiceDialog";
import { DetailGhost } from "@/components/ghost";
import {
  AddCustomerEmail,
  INVOICE_DRAFT_EDITOR_ID,
  InvoiceDraftEditor,
  type InvoiceDraftEditorHandle,
} from "@/components/InvoiceDraftEditor";
import { InvoiceOriginTag, InvoiceStatusBadge } from "@/components/InvoicesTable";
import { InvoicingUpgradeDialog } from "@/components/InvoicingUpgradeDialog";
import { EmptyState, SectionCard } from "@/components/ui-bits";
import {
  AlertDialog,
  AlertDialogAction,
  AlertDialogCancel,
  AlertDialogContent,
  AlertDialogDescription,
  AlertDialogFooter,
  AlertDialogHeader,
  AlertDialogTitle,
} from "@/components/ui/alert-dialog";
import { Button } from "@/components/ui/button";
import { BackLink } from "@/components/BackLink";
import {
  Dialog,
  DialogContent,
  DialogDescription,
  DialogHeader,
  DialogTitle,
} from "@/components/ui/dialog";
import {
  DropdownMenu,
  DropdownMenuContent,
  DropdownMenuItem,
  DropdownMenuLabel,
  DropdownMenuSeparator,
  DropdownMenuTrigger,
} from "@/components/ui/dropdown-menu";
import { ApiError, toastApiError } from "@/lib/api";
import { useBusinessId, useCustomer } from "@/lib/api/hooks";
import {
  SAVE_UNSUPPORTED_MESSAGE,
  fetchInvoicePdf,
  isCustomerHasNoEmail,
  isFeatureNotAvailable,
  saveBlob,
  useInvoice,
  useInvoicingEntitled,
  useIssueInvoice,
  useMarkInvoicePaid,
  useSendInvoice,
  useVoidAndRedoInvoice,
  useVoidInvoice,
  type Invoice,
} from "@/lib/api/invoices";
import { customerDisplayName } from "@/lib/api/types";
import { RequireAuth } from "@/lib/auth/RequireAuth";
import { formatInTz, formatMoney, ukDate } from "@/lib/format";
import { paidRowLabel } from "@/lib/invoice-labels";
import {
  formatVatRate,
  invoiceAllows,
  invoiceBalanceMinor,
  invoiceLinkedRecord,
  linkedRecordEntries,
  showsVat,
  splitLineDescription,
  type InvoiceAddress,
} from "@/lib/invoices";
import { isNativeApp, saasPurchasesAllowedInApp } from "@/lib/native";
import { PERMISSIONS } from "@/lib/permissions";
import { RequirePermission, useTenant } from "@/lib/tenant/tenant-context";

export const Route = createFileRoute("/invoices/$invoiceId")({
  head: () => ({
    meta: [
      { title: "Invoice — RECAVO" },
      { name: "description", content: "Invoice detail: lines, totals, payment and PDF." },
    ],
  }),
  component: () => (
    <RequireAuth>
      <AppShell>
        <RequirePermission permission={PERMISSIONS.INVOICE_READ}>
          <InvoiceDetail />
        </RequirePermission>
      </AppShell>
    </RequireAuth>
  ),
});

function addressLines(address: InvoiceAddress | null): string[] {
  if (!address) return [];
  return [
    address.line1,
    address.line2,
    [address.city, address.region].filter(Boolean).join(", "),
    address.postalCode,
    address.country,
  ].filter((part): part is string => Boolean(part && part.trim()));
}

function InvoiceDetail() {
  const { invoiceId } = Route.useParams();
  const tenant = useTenant();
  const navigate = useNavigate();
  // Invoices are opened from a booking, a client's profile, the list… so the
  // back control retraces that step. Only a cold open (email link, refresh)
  // has nowhere to go back to, and then "All invoices" is the sensible place.
  const businessId = useBusinessId();
  const invoiceQuery = useInvoice(invoiceId);
  const invoice = invoiceQuery.data;
  const customer = useCustomer(invoice?.customerId);
  const entitled = useInvoicingEntitled();

  const issue = useIssueInvoice();
  const send = useSendInvoice();
  const markPaid = useMarkInvoicePaid();
  const voidInvoice = useVoidInvoice();
  const voidAndRedo = useVoidAndRedoInvoice();

  const [confirmVoid, setConfirmVoid] = useState(false);
  const [confirmRedo, setConfirmRedo] = useState(false);
  const [confirmDelete, setConfirmDelete] = useState(false);
  const [confirmPaid, setConfirmPaid] = useState(false);
  const [previewBlob, setPreviewBlob] = useState<Blob | null>(null);
  const [pdfBusy, setPdfBusy] = useState<"download" | "preview" | null>(null);
  const editor = useRef<InvoiceDraftEditorHandle>(null);
  const [editorDirty, setEditorDirty] = useState(false);
  const [upsell, setUpsell] = useState(false);
  const [bookingOpen, setBookingOpen] = useState(false);

  const canManage = tenant.can(PERMISSIONS.INVOICE_MANAGE);
  const timezone = invoice?.seller.timezone ?? tenant.business?.defaultTimezone ?? "Europe/London";

  if (invoiceQuery.isLoading) return <DetailGhost />;
  if (invoiceQuery.isError || !invoice) {
    return (
      <EmptyState
        title="Invoice not found"
        description={
          invoiceQuery.error instanceof ApiError
            ? invoiceQuery.error.detail || invoiceQuery.error.title
            : "This invoice may have been removed."
        }
        action={
          <Button asChild>
            <Link to="/invoices">Back to invoices</Link>
          </Button>
        }
      />
    );
  }

  const inv: Invoice = invoice;
  const balance = invoiceBalanceMinor(inv);
  const vat = showsVat(inv);
  const record = invoiceLinkedRecord(inv);
  const customerName = customer.data ? customerDisplayName(customer.data) : inv.billTo.name;
  const customerEmail = inv.billTo.email ?? customer.data?.emailNormalised ?? null;
  const busy =
    issue.isPending ||
    send.isPending ||
    markPaid.isPending ||
    voidInvoice.isPending ||
    voidAndRedo.isPending;

  const allows = (action: Parameters<typeof invoiceAllows>[1]) =>
    canManage && invoiceAllows(inv.status, action);

  const guardEntitled = (): boolean => {
    if (entitled === false) {
      setUpsell(true);
      return false;
    }
    return true;
  };

  // PDFs are rendered from the saved draft and issuing freezes it, so unsaved edits are
  // saved first — otherwise the preview shows the last saved copy and looks as if the
  // change was ignored.
  const savePendingEdits = async (): Promise<boolean> => {
    if (!editorDirty || !editor.current) return true;
    const saved = await editor.current.save();
    if (saved) return true;
    toast.error("Fix the highlighted fields first", {
      description: "Your latest changes couldn't be saved, so they aren't on the invoice yet.",
    });
    document.getElementById(INVOICE_DRAFT_EDITOR_ID)?.scrollIntoView({ behavior: "smooth" });
    return false;
  };

  const downloadPdf = async () => {
    setPdfBusy("download");
    try {
      if (!(await savePendingEdits())) return;
      const outcome = await saveBlob(await fetchInvoicePdf(businessId, inv));
      if (outcome === "unsupported") {
        toast.error(SAVE_UNSUPPORTED_MESSAGE.title, {
          description: SAVE_UNSUPPORTED_MESSAGE.description,
        });
      }
    } catch (err) {
      toastApiError(err, "Couldn't download the PDF");
    } finally {
      setPdfBusy(null);
    }
  };

  const previewPdf = async () => {
    setPdfBusy("preview");
    try {
      if (!(await savePendingEdits())) return;
      const { blob } = await fetchInvoicePdf(businessId, inv);
      setPreviewBlob(blob);
    } catch (err) {
      toastApiError(err, "Couldn't load the PDF");
    } finally {
      setPdfBusy(null);
    }
  };

  const closePreview = () => setPreviewBlob(null);

  const doIssue = async (withSend: boolean) => {
    if (!guardEntitled()) return;
    // Issuing freezes the saved draft; edits still sitting in the form would be lost.
    if (!(await savePendingEdits())) return;
    try {
      const issued = await issue.mutateAsync({ invoiceId: inv.id, send: withSend });
      toast.success(
        withSend ? `Invoice ${issued.number} issued and sent` : `Invoice ${issued.number} issued`,
        withSend ? undefined : { description: "Download the PDF or send it when you're ready." },
      );
      if (!withSend) void downloadPdf();
    } catch (err) {
      if (isFeatureNotAvailable(err)) setUpsell(true);
      else if (isCustomerHasNoEmail(err)) {
        toast.error("This client has no email address", {
          description: "Add one to their profile, or issue and download the PDF instead.",
        });
      }
    }
  };

  const doSend = async () => {
    if (!guardEntitled()) return;
    try {
      await send.mutateAsync({ invoiceId: inv.id });
      toast.success(`Invoice ${inv.number} sent`, {
        description: customerEmail ? `Emailed to ${customerEmail}` : undefined,
      });
    } catch (err) {
      if (isFeatureNotAvailable(err)) setUpsell(true);
      else if (isCustomerHasNoEmail(err)) {
        toast.error("This client has no email address", {
          description: "Add one to their profile and try again.",
        });
      }
    }
  };

  const doMarkPaid = async () => {
    if (!guardEntitled()) return;
    try {
      await markPaid.mutateAsync({ invoiceId: inv.id });
      toast.success(`Invoice ${inv.number} marked as paid`);
    } catch (err) {
      if (isFeatureNotAvailable(err)) setUpsell(true);
    } finally {
      setConfirmPaid(false);
    }
  };

  const doVoid = async () => {
    if (!guardEntitled()) return;
    try {
      await voidInvoice.mutateAsync({ invoiceId: inv.id });
      toast.success(`Invoice ${inv.number} voided`, {
        description: "It stays on record stamped VOID; the number is not reused.",
      });
    } catch (err) {
      if (isFeatureNotAvailable(err)) setUpsell(true);
    } finally {
      setConfirmVoid(false);
    }
  };

  const doVoidAndRedo = async () => {
    if (!guardEntitled()) return;
    try {
      const { invoice: draft } = await voidAndRedo.mutateAsync({ invoiceId: inv.id });
      toast.success(`Invoice ${inv.number} voided — new draft opened`, {
        description: "Correct the copy and issue it when ready.",
      });
      setConfirmRedo(false);
      void navigate({ to: "/invoices/$invoiceId", params: { invoiceId: draft.id } });
    } catch (err) {
      if (isFeatureNotAvailable(err)) setUpsell(true);
      setConfirmRedo(false);
    }
  };

  const title = inv.number ?? "Draft invoice";

  return (
    <>
      <BackLink fallbackTo="/invoices" fallbackLabel="All invoices" />

      <div className="surface-card flex flex-col gap-5 p-6 lg:flex-row lg:items-start lg:justify-between">
        <div className="min-w-0">
          <div className="flex flex-wrap items-center gap-3">
            <h1 className="text-2xl font-semibold tracking-tight">{title}</h1>
            <InvoiceStatusBadge invoice={inv} />
            <InvoiceOriginTag invoice={inv} />
          </div>
          <p className="mt-1 text-sm text-muted-foreground">
            <Link
              to="/clients/$clientId"
              params={{ clientId: inv.customerId }}
              className="font-medium text-foreground hover:underline"
            >
              {customerName}
            </Link>
            {customerEmail ? ` · ${customerEmail}` : " · No email on file"}
            {inv.bookingReference ? (
              <>
                {" · "}
                <button
                  type="button"
                  className="font-mono text-xs hover:underline"
                  onClick={() => setBookingOpen(true)}
                >
                  {inv.bookingReference}
                </button>
              </>
            ) : null}
          </p>
          {inv.status !== "draft" &&
          !customerEmail &&
          customer.data &&
          customer.data.status !== "anonymised" &&
          tenant.can(PERMISSIONS.CUSTOMER_UPDATE) ? (
            <div className="mt-3 max-w-md">
              <AddCustomerEmail customer={customer.data} />
            </div>
          ) : null}
          <dl className="mt-3 grid grid-cols-2 gap-x-6 gap-y-1 text-sm sm:grid-cols-4">
            <div>
              <dt className="text-xs text-muted-foreground">Issued</dt>
              <dd>{inv.issueDate ? ukDate(inv.issueDate) : "—"}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Due</dt>
              <dd>{inv.dueDate ? ukDate(inv.dueDate) : "—"}</dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Total</dt>
              <dd className="tabular-nums font-medium">
                {formatMoney(inv.totalMinor, inv.currency)}
              </dd>
            </div>
            <div>
              <dt className="text-xs text-muted-foreground">Balance due</dt>
              <dd className="tabular-nums font-medium">
                {inv.status === "void" ? "—" : formatMoney(balance, inv.currency)}
              </dd>
            </div>
          </dl>
          <p className="mt-3 text-xs text-muted-foreground">
            {inv.sentAt
              ? `Sent ${formatInTz(inv.sentAt, timezone)}`
              : inv.status === "issued" || inv.status === "paid"
                ? "Not sent"
                : null}
            {inv.paidAt ? ` · Paid ${formatInTz(inv.paidAt, timezone)}` : null}
            {inv.voidedAt ? ` · Voided ${formatInTz(inv.voidedAt, timezone)}` : null}
          </p>
        </div>

        <div className="flex flex-wrap gap-2 lg:justify-end">
          <Button variant="outline" disabled={pdfBusy !== null} onClick={() => void previewPdf()}>
            <Eye className="size-4" />{" "}
            {pdfBusy === "preview" ? "Loading…" : editorDirty ? "Save & preview" : "Preview"}
          </Button>
          <Button variant="outline" disabled={pdfBusy !== null} onClick={() => void downloadPdf()}>
            <Download className="size-4" />{" "}
            {pdfBusy === "download"
              ? "Preparing…"
              : isNativeApp()
                ? editorDirty
                  ? "Save & share PDF"
                  : "Share PDF"
                : editorDirty
                  ? "Save & download PDF"
                  : "Download PDF"}
          </Button>
          {allows("issue") ? (
            <DropdownMenu>
              <DropdownMenuTrigger asChild>
                <Button disabled={busy || inv.lines.length === 0}>
                  <Send className="size-4" /> {issue.isPending ? "Issuing…" : "Issue"}
                  <ChevronDown className="size-4 opacity-70" />
                </Button>
              </DropdownMenuTrigger>
              <DropdownMenuContent align="end" className="w-64">
                <DropdownMenuLabel className="text-xs font-normal text-muted-foreground">
                  Allocates the next number and locks the invoice.
                </DropdownMenuLabel>
                <DropdownMenuSeparator />
                <DropdownMenuItem disabled={!customerEmail} onSelect={() => void doIssue(true)}>
                  <Mail className="size-4" />
                  <span className="flex-1">Issue &amp; send</span>
                  {!customerEmail ? (
                    <span className="text-xs text-muted-foreground">No email</span>
                  ) : null}
                </DropdownMenuItem>
                <DropdownMenuItem onSelect={() => void doIssue(false)}>
                  <Download className="size-4" />
                  <span className="flex-1">Issue &amp; download</span>
                </DropdownMenuItem>
              </DropdownMenuContent>
            </DropdownMenu>
          ) : null}
          {allows("send") ? (
            <Button
              variant={inv.sentAt ? "outline" : "default"}
              disabled={busy || !customerEmail}
              title={!customerEmail ? "Add an email address to the client first" : undefined}
              onClick={() => void doSend()}
            >
              <Mail className="size-4" />
              {send.isPending ? "Sending…" : inv.sentAt ? "Resend" : "Send"}
            </Button>
          ) : null}
          {allows("markPaid") ? (
            <Button variant="outline" disabled={busy} onClick={() => setConfirmPaid(true)}>
              <CheckCircle2 className="size-4" /> Mark paid
            </Button>
          ) : null}
          {allows("redo") ? (
            <Button
              variant="outline"
              disabled={busy}
              title="Void this invoice and open a corrected copy as a new draft"
              onClick={() => setConfirmRedo(true)}
            >
              <RefreshCw className="size-4" /> Void &amp; redo
            </Button>
          ) : null}
          {allows("void") ? (
            <Button variant="ghost" disabled={busy} onClick={() => setConfirmVoid(true)}>
              <Ban className="size-4" /> Void
            </Button>
          ) : null}
          {allows("delete") ? (
            <Button
              variant="ghost"
              disabled={busy}
              className="text-muted-foreground hover:text-destructive"
              onClick={() => setConfirmDelete(true)}
            >
              <Trash2 className="size-4" /> Delete draft
            </Button>
          ) : null}
        </div>
      </div>

      {inv.status === "draft" ? (
        <InvoiceDraftEditor
          ref={editor}
          invoice={inv}
          disabled={!canManage || entitled === false}
          onDirtyChange={setEditorDirty}
        />
      ) : null}

      {inv.status === "draft" && entitled === false && canManage ? (
        <p className="text-sm text-muted-foreground">
          {saasPurchasesAllowedInApp() ? (
            <>
              Invoicing isn’t on your plan, so this draft can’t be edited or issued until the
              bolt-on is added.{" "}
              <button type="button" className="underline" onClick={() => setUpsell(true)}>
                Add invoicing
              </button>
            </>
          ) : (
            // Purchase prompt only where the bolt-on can be bought (saasPurchasesAllowedInApp).
            <>Invoicing isn’t on your plan, so this draft can’t be edited or issued.</>
          )}
        </p>
      ) : null}

      <div className="grid gap-5 xl:grid-cols-[minmax(0,2fr)_minmax(0,1fr)]">
        <SectionCard title="Lines" bodyClassName="p-0">
          {record ? (
            <div className="border-b px-4 py-3 text-sm">
              <p className="text-xs font-medium text-muted-foreground">{record.label}</p>
              {linkedRecordEntries(record).map((entry) => (
                <p key={entry} className="mt-0.5 font-medium">
                  {entry}
                </p>
              ))}
            </div>
          ) : null}
          <div className="overflow-x-auto">
            <table className="w-full text-sm">
              <thead className="bg-secondary/60 text-xs text-muted-foreground">
                <tr>
                  <th className="px-4 py-2.5 text-left font-medium">Description</th>
                  <th className="px-4 py-2.5 text-right font-medium">Qty</th>
                  <th className="px-4 py-2.5 text-right font-medium">Unit</th>
                  {vat ? <th className="px-4 py-2.5 text-right font-medium">Net</th> : null}
                  {vat ? <th className="px-4 py-2.5 text-right font-medium">VAT</th> : null}
                  <th className="px-4 py-2.5 text-right font-medium">Total</th>
                </tr>
              </thead>
              <tbody className="divide-y">
                {inv.lines.map((line) => {
                  const { heading, details } = splitLineDescription(line.description);
                  return (
                    <tr key={line.id}>
                      <td className="px-4 py-3">
                        {heading}
                        {vat && !line.taxable ? (
                          <span className="ml-2 text-xs text-muted-foreground">(no VAT)</span>
                        ) : null}
                        {details.length > 0 ? (
                          <ul className="mt-0.5 text-xs text-muted-foreground">
                            {details.map((detail, i) => (
                              <li key={i}>{detail}</li>
                            ))}
                          </ul>
                        ) : null}
                      </td>
                      <td className="px-4 py-3 text-right tabular-nums">{line.quantity}</td>
                      <td className="px-4 py-3 text-right tabular-nums">
                        {formatMoney(line.unitPriceMinor, inv.currency)}
                      </td>
                      {vat ? (
                        <td className="px-4 py-3 text-right tabular-nums">
                          {formatMoney(line.netMinor, inv.currency)}
                        </td>
                      ) : null}
                      {vat ? (
                        <td className="px-4 py-3 text-right tabular-nums">
                          {formatMoney(line.vatMinor, inv.currency)}
                        </td>
                      ) : null}
                      <td className="px-4 py-3 text-right tabular-nums font-medium">
                        {formatMoney(line.totalMinor, inv.currency)}
                      </td>
                    </tr>
                  );
                })}
              </tbody>
            </table>
          </div>
          <dl className="ml-auto grid w-full max-w-xs gap-1.5 border-t px-4 py-4 text-sm">
            {vat ? (
              <>
                <div className="flex justify-between">
                  <dt className="text-muted-foreground">Subtotal</dt>
                  <dd className="tabular-nums">{formatMoney(inv.subtotalMinor, inv.currency)}</dd>
                </div>
                <div className="flex justify-between">
                  <dt className="text-muted-foreground">
                    VAT @ {formatVatRate(inv.vatRateBps ?? 0)}
                  </dt>
                  <dd className="tabular-nums">{formatMoney(inv.vatMinor, inv.currency)}</dd>
                </div>
              </>
            ) : null}
            <div className="flex justify-between font-medium">
              <dt>Total</dt>
              <dd className="tabular-nums">{formatMoney(inv.totalMinor, inv.currency)}</dd>
            </div>
            {inv.paidMinor > 0 ? (
              <div className="flex justify-between">
                <dt className="text-muted-foreground">{paidRowLabel(inv)}</dt>
                <dd className="tabular-nums">−{formatMoney(inv.paidMinor, inv.currency)}</dd>
              </div>
            ) : null}
            {inv.status !== "void" ? (
              <div className="flex justify-between border-t pt-1.5 font-semibold">
                <dt>Balance due</dt>
                <dd className="tabular-nums">{formatMoney(balance, inv.currency)}</dd>
              </div>
            ) : null}
          </dl>
          {inv.notes ? (
            <div className="border-t px-4 py-4 text-sm">
              <p className="text-xs font-medium text-muted-foreground">Notes</p>
              <p className="mt-1 whitespace-pre-wrap">{inv.notes}</p>
            </div>
          ) : null}
        </SectionCard>

        <div className="grid gap-5 self-start">
          <SectionCard
            title="Parties"
            description={
              inv.status === "draft"
                ? "Filled from your current settings when you issue."
                : "Frozen when the invoice was issued."
            }
          >
            <div className="grid gap-4 text-sm">
              <div>
                <p className="text-xs font-medium text-muted-foreground">From</p>
                <p className="mt-1 font-medium">{inv.seller.legalName || inv.seller.tradingName}</p>
                {inv.seller.tradingName && inv.seller.tradingName !== inv.seller.legalName ? (
                  <p className="text-muted-foreground">trading as {inv.seller.tradingName}</p>
                ) : null}
                {addressLines(inv.seller.address).map((l) => (
                  <p key={l} className="text-muted-foreground">
                    {l}
                  </p>
                ))}
                {inv.seller.vatNumber ? (
                  <p className="text-muted-foreground">VAT {inv.seller.vatNumber}</p>
                ) : null}
                {inv.taxTreatment === "not_vat_registered" ? (
                  <p className="text-xs text-muted-foreground">Not VAT registered</p>
                ) : null}
              </div>
              <div>
                <p className="text-xs font-medium text-muted-foreground">Bill to</p>
                <p className="mt-1 font-medium">
                  {inv.status === "draft" ? customerName : inv.billTo.name}
                </p>
                {inv.billTo.email ? (
                  <p className="text-muted-foreground">{inv.billTo.email}</p>
                ) : null}
                {addressLines(inv.billTo.address).map((l) => (
                  <p key={l} className="text-muted-foreground">
                    {l}
                  </p>
                ))}
              </div>
            </div>
          </SectionCard>

          {inv.paymentInstructions ? (
            <SectionCard
              title="How to pay"
              description="Printed on the PDF while a balance is due."
            >
              <dl className="grid gap-1.5 text-sm">
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">Account name</dt>
                  <dd className="text-right">{inv.paymentInstructions.accountName}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">Sort code</dt>
                  <dd className="font-mono">{inv.paymentInstructions.sortCode}</dd>
                </div>
                <div className="flex justify-between gap-4">
                  <dt className="text-muted-foreground">Account number</dt>
                  <dd className="font-mono">{inv.paymentInstructions.accountNumber}</dd>
                </div>
                {inv.paymentInstructions.iban ? (
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted-foreground">IBAN</dt>
                    <dd className="font-mono">{inv.paymentInstructions.iban}</dd>
                  </div>
                ) : null}
                {inv.paymentInstructions.bic ? (
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted-foreground">BIC</dt>
                    <dd className="font-mono">{inv.paymentInstructions.bic}</dd>
                  </div>
                ) : null}
                {inv.number ? (
                  <div className="flex justify-between gap-4">
                    <dt className="text-muted-foreground">Reference</dt>
                    <dd className="font-mono">{inv.number}</dd>
                  </div>
                ) : null}
              </dl>
            </SectionCard>
          ) : null}

          {inv.footerNote ? (
            <SectionCard title="Footer">
              <p className="whitespace-pre-wrap text-sm text-muted-foreground">{inv.footerNote}</p>
            </SectionCard>
          ) : null}
        </div>
      </div>

      <Dialog open={previewBlob !== null} onOpenChange={(open) => !open && closePreview()}>
        <DialogContent className="max-w-4xl">
          <DialogHeader>
            <DialogTitle>{title}</DialogTitle>
            <DialogDescription>
              {inv.status === "draft"
                ? "Watermarked DRAFT until issued."
                : inv.status === "paid"
                  ? "Stamped PAID."
                  : inv.status === "void"
                    ? "Stamped VOID."
                    : "As the client will receive it."}
            </DialogDescription>
          </DialogHeader>
          {previewBlob ? (
            <PdfPreview blob={previewBlob} title={`${title} PDF`} className="h-[70vh] w-full" />
          ) : null}
        </DialogContent>
      </Dialog>

      <AlertDialog open={confirmPaid} onOpenChange={setConfirmPaid}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Mark {inv.number} as paid?</AlertDialogTitle>
            <AlertDialogDescription>
              Records {formatMoney(balance, inv.currency)} as received outside RECAVO (bank
              transfer, cash…). The PDF will be stamped PAID. This can’t be undone.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Not yet</AlertDialogCancel>
            <AlertDialogAction disabled={markPaid.isPending} onClick={() => void doMarkPaid()}>
              Mark paid
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmVoid} onOpenChange={setConfirmVoid}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Void {inv.number}?</AlertDialogTitle>
            <AlertDialogDescription>
              {inv.number} stays on record and its number is never reused. The client&apos;s copy
              (their account and the PDF) will show VOID, and it disappears from your day-to-day
              list. {inv.status === "paid" ? "The payment stays recorded against it. " : ""}
              To bill the corrected amount instead, use &ldquo;Void &amp; redo&rdquo;.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction disabled={voidInvoice.isPending} onClick={() => void doVoid()}>
              {voidInvoice.isPending ? "Voiding…" : "Void invoice"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <AlertDialog open={confirmRedo} onOpenChange={setConfirmRedo}>
        <AlertDialogContent>
          <AlertDialogHeader>
            <AlertDialogTitle>Void {inv.number} and start a corrected copy?</AlertDialogTitle>
            <AlertDialogDescription>
              {inv.number} is voided — it stays on record stamped VOID and the client&apos;s copy
              shows that. A new draft is opened with the same lines, client, notes
              {record ? ` and ${record.label.toLowerCase()}` : ""}
              {inv.paidMinor > 0
                ? `, with the ${formatMoney(inv.paidMinor, inv.currency)} already received carried over`
                : ""}
              . Fix what was wrong, then issue it to get the next number.
            </AlertDialogDescription>
          </AlertDialogHeader>
          <AlertDialogFooter>
            <AlertDialogCancel>Keep it</AlertDialogCancel>
            <AlertDialogAction
              disabled={voidAndRedo.isPending}
              onClick={() => void doVoidAndRedo()}
            >
              {voidAndRedo.isPending ? "Working…" : "Void & open copy"}
            </AlertDialogAction>
          </AlertDialogFooter>
        </AlertDialogContent>
      </AlertDialog>

      <DeleteDraftInvoiceDialog
        invoice={confirmDelete ? inv : null}
        onOpenChange={setConfirmDelete}
        onDeleted={() => void navigate({ to: "/invoices" })}
      />

      <InvoicingUpgradeDialog open={upsell} onOpenChange={setUpsell} />
      {inv.bookingId ? (
        <BookingPanel
          bookingId={bookingOpen ? inv.bookingId : null}
          onClose={() => setBookingOpen(false)}
        />
      ) : null}
    </>
  );
}
