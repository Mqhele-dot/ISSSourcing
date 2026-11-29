import { useMutation } from "@tanstack/react-query";
import {useRef} from "react";
import { errorMessageWithRequestId, requestJson } from "@/lib/queryClient";
import {
  invalidateAfterCaptureWorkflow,
  invalidateAfterInvoiceLifecycle,
  invalidateAfterPaymentBatch,
} from "./ap-invalidate";
import type { ApprovalPreview } from "./types";

export type ApPaymentBatchPayload = {
  paymentMethod: string;
  scheduledDate: string | undefined;
  invoiceIds: number[];
};

export type ApCapturePayload = {
  supplierId: number;
  source: string;
  invoiceNumber: string | undefined;
  totalAmount: number;
  confidenceScore: number;
  reviewerNotes: string | undefined;
  extractedHeader: Record<string, string>;
  extractedLines: unknown[];
};

export type ApPaymentBatchApproveInput =
  | number
  | { batchId: number; adminOverride?: boolean; overrideReason?: string };

function invoiceApprovalDeniedDescription(err: unknown): string {
  const st = (err as Error & { status?: number })?.status;
  if (st === 403) {
    return "Invoice submit, approve, reject, and withdraw require an administrator.";
  }
  return errorMessageWithRequestId(err);
}

export function useApWorkspaceMutations(toast: {
  toast: (opts: { title: string; description?: string; variant?: "destructive" }) => void;
}) {
  const { toast: showToast } = toast;
  const batchKeys=useRef(new Map<string,string>());
  const batchKey=(body:unknown)=>{const hash=JSON.stringify(body);let key=batchKeys.current.get(hash);if(!key){key=crypto.randomUUID();if(batchKeys.current.size>=20)batchKeys.current.clear();batchKeys.current.set(hash,key);}return key;};

  const createCaptureMutation = useMutation({
    mutationFn: async (payload: ApCapturePayload) =>
      requestJson("POST", "/api/ap/captures", payload),
    onSuccess: async () => {
      await invalidateAfterCaptureWorkflow();
      showToast({ title: "AP capture staged", description: "The invoice capture is now in the AP inbox." });
    },
    onError: (mutationError) =>
      showToast({
        title: "Capture failed",
        description: errorMessageWithRequestId(mutationError),
        variant: "destructive",
      }),
  });

  const promoteCaptureMutation = useMutation({
    mutationFn: (captureId: number) => requestJson("POST", `/api/ap/captures/${captureId}/promote`, {}),
    onSuccess: async () => {
      await invalidateAfterCaptureWorkflow();
      showToast({
        title: "Capture promoted",
        description: "The staged invoice has been converted into an AP invoice.",
      });
    },
    onError: (e) =>
      showToast({
        title: "Promote failed",
        description: errorMessageWithRequestId(e),
        variant: "destructive",
      }),
  });

  const previewApproversMutation = useMutation({
    mutationFn: (invoiceId: number) =>
      requestJson<ApprovalPreview>("GET", `/api/ap/invoices/${invoiceId}/approval-preview`),
    onSuccess: (data) => {
      const summary =
        data.suggestedApprovers.length > 0
          ? data.suggestedApprovers.map((item) => `${item.username} (L${item.approvalLevel})`).join(", ")
          : "No approvers suggested for the current amount band.";
      showToast({ title: "Approval preview", description: summary });
    },
    onError: (mutationError) =>
      showToast({
        title: "Approver preview failed",
        description: errorMessageWithRequestId(mutationError),
        variant: "destructive",
      }),
  });

  const submitApprovalMutation = useMutation({
    mutationFn: (invoiceId: number) => requestJson("POST", `/api/ap/invoices/${invoiceId}/submit-approval`, {}),
    onSuccess: async () => {
      await invalidateAfterInvoiceLifecycle();
      showToast({ title: "Invoice queued", description: "The invoice is now awaiting approval." });
    },
    onError: (e) =>
      showToast({
        title: "Submit for approval failed",
        description: invoiceApprovalDeniedDescription(e),
        variant: "destructive",
      }),
  });

  const matchInvoiceMutation = useMutation({
    mutationFn: (invoiceId: number) =>
      requestJson("POST", `/api/ap/invoices/${invoiceId}/match`, {
        priceTolerancePct: 2,
        quantityTolerancePct: 2,
        taxTolerancePct: 0,
      }),
    onSuccess: async () => {
      await invalidateAfterInvoiceLifecycle();
      showToast({ title: "Match complete", description: "The invoice match result has been refreshed." });
    },
    onError: (e) =>
      showToast({
        title: "Match failed",
        description: errorMessageWithRequestId(e),
        variant: "destructive",
      }),
  });

  const approveInvoiceMutation = useMutation({
    mutationFn: (invoiceId: number) => requestJson<{status:string;savingsSourceEvidence?:{state:string}|null}>("POST", `/api/ap/invoices/${invoiceId}/approve`, {},{headers:{"Idempotency-Key":batchKey({invoiceApproval:invoiceId})}}),
    onSuccess: async (result,invoiceId) => {
      batchKeys.current.delete(JSON.stringify({invoiceApproval:invoiceId}));
      await invalidateAfterInvoiceLifecycle();
      showToast({
        title: result.status==="APPROVED"?"Invoice approved":"Approval step recorded",
        description: result.status!=="APPROVED"?"Further independent approval is required.":result.savingsSourceEvidence?"Approval source facts were captured. Savings eligibility still needs verification.":"The invoice is now ready for payment batching.",
      });
    },
    onError: (e) =>
      showToast({
        title: "Approve failed",
        description: invoiceApprovalDeniedDescription(e),
        variant: "destructive",
      }),
  });

  const rejectInvoiceMutation = useMutation({
    mutationFn: (invoiceId: number) =>
      requestJson("POST", `/api/ap/invoices/${invoiceId}/reject`, {
        comment: "Rejected from AP workbench",
      }),
    onSuccess: async () => {
      await invalidateAfterInvoiceLifecycle();
      showToast({
        title: "Invoice rejected",
        description: "The invoice has been sent to exception handling.",
      });
    },
    onError: (e) =>
      showToast({
        title: "Reject failed",
        description: invoiceApprovalDeniedDescription(e),
        variant: "destructive",
      }),
  });

  const withdrawInvoiceApprovalMutation = useMutation({
    mutationFn: (invoiceId: number) =>
      requestJson("POST", `/api/ap/invoices/${invoiceId}/withdraw-approval`, {
        comment: "Withdrawn from approval queue (admin)",
      }),
    onSuccess: async () => {
      await invalidateAfterInvoiceLifecycle();
      showToast({
        title: "Invoice returned to draft",
        description: "The invoice was withdrawn from the approval queue and can be edited or resubmitted.",
      });
    },
    onError: (e) =>
      showToast({
        title: "Withdraw failed",
        description: invoiceApprovalDeniedDescription(e),
        variant: "destructive",
      }),
  });

  const createBatchMutation = useMutation({
    mutationFn: (body: ApPaymentBatchPayload) =>
      requestJson("POST", "/api/ap/payment-batches", {
        batchNumber: "",
        status: "PENDING_APPROVAL",
        paymentMethod: body.paymentMethod,
        scheduledDate: body.scheduledDate,
        invoiceIds: body.invoiceIds,
      },{headers:{"Idempotency-Key":batchKey(body)}}),
    onSuccess: async () => {
      await invalidateAfterPaymentBatch();
      batchKeys.current.clear();
      showToast({
        title: "Batch created",
        description: "The payment batch is waiting for release approval.",
      });
    },
    onError: (mutationError) =>
      showToast({
        title: "Batch failed",
        description: errorMessageWithRequestId(mutationError),
        variant: "destructive",
      }),
  });

  const approveBatchMutation = useMutation({
    mutationFn: (input: ApPaymentBatchApproveInput) => {
      const batchId = typeof input === "number" ? input : input.batchId;
      const body =
        typeof input === "object" && input.adminOverride
          ? { adminOverride: true, overrideReason: input.overrideReason ?? "" }
          : {};
      return requestJson("POST", `/api/ap/payment-batches/${batchId}/approve`, body);
    },
    onSuccess: async () => {
      await invalidateAfterPaymentBatch();
      showToast({ title: "Batch approved", description: "The payment batch can now be released." });
    },
    onError: (e) =>
      showToast({
        title: "Approve batch failed",
        description: errorMessageWithRequestId(e),
        variant: "destructive",
      }),
  });

  const releaseBatchMutation = useMutation({
    mutationFn: (input: ApPaymentBatchApproveInput) => {
      const batchId = typeof input === "number" ? input : input.batchId;
      const body =
        typeof input === "object" && input.adminOverride
          ? { adminOverride: true, overrideReason: input.overrideReason ?? "" }
          : {};
      return requestJson("POST", `/api/ap/payment-batches/${batchId}/release`, body);
    },
    onSuccess: async () => {
      await invalidateAfterPaymentBatch();
      showToast({ title: "Batch released", description: "Payments were posted for the batch items." });
    },
    onError: (e) =>
      showToast({
        title: "Release batch failed",
        description: errorMessageWithRequestId(e),
        variant: "destructive",
      }),
  });

  return {
    createCaptureMutation,
    promoteCaptureMutation,
    previewApproversMutation,
    submitApprovalMutation,
    matchInvoiceMutation,
    approveInvoiceMutation,
    rejectInvoiceMutation,
    withdrawInvoiceApprovalMutation,
    createBatchMutation,
    approveBatchMutation,
    releaseBatchMutation,
  };
}
