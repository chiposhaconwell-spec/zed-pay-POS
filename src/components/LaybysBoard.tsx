import React, { useState, useEffect } from 'react';
import { jsPDF } from 'jspdf';
import { exportAndSharePdf, safeSystemPrint, dispatchPdfToWhatsApp, sharePdfFileDirectly, WhatsAppPdfDispatchResult } from '../androidUtils';
import { runSql, persistTablesToStorage, upsertCustomerSync, logEmployeeAudit, syncAllAccountingSystems, getCentralBranches, getCustomPaymentMethods, resolvePaymentMethodBucket, calculateLoyaltyPoints, isWalkInCustomerName, getActiveBusinessId, getActiveStoreId, sqlEsc } from '../db';
import { syncSaleToFirestoreOfflineSafe } from '../firebase';
import { 
  Users, 
  Search, 
  Coins, 
  ArrowRight, 
  Calendar, 
  Percent, 
  CheckCircle, 
  Plus, 
  UserPlus, 
  Phone, 
  Mail, 
  DollarSign, 
  ShoppingBag, 
  Receipt, 
  Printer, 
  Eye, 
  AlertTriangle,
  Camera,
  Activity,
  Send,
  Share2,
  Download
} from 'lucide-react';
import { motion, AnimatePresence } from 'motion/react';
import { StoreSettings, CustomPaymentMethod } from '../types';
import { DEFAULT_COMPANY_LOGO } from '../App';

interface LaybysBoardProps {
  settings: StoreSettings;
  activeStore?: string;
  onTriggerSalesCounterAction?: (action: 'camera' | 'cashup') => void;
}

interface Layby {
  id: string;
  customer_id: number | null;
  customer_name: string;
  customer_phone: string;
  customer_email: string;
  subtotal_amount?: number;
  discount_amount?: number;
  discount_type?: 'percent' | 'fixed' | string;
  discount_value?: number;
  total_amount: number;
  deposit_amount: number;
  amount_paid: number;
  balance_due: number;
  status: 'PENDING' | 'COMPLETED' | 'CANCELLED';
  items_json: string; // serialized JSON array
  store_id?: string;
  created_at: string;
}

interface Installment {
  id: string;
  layby_id: string;
  amount: number;
  payment_method: string;
  received_by: string;
  created_at: string;
}

export default function LaybysBoard({ settings, activeStore = '', onTriggerSalesCounterAction }: LaybysBoardProps) {
  const [laybys, setLaybys] = useState<Layby[]>([]);
  const [showSaleOptions, setShowSaleOptions] = useState(false);
  const [selectedLayby, setSelectedLayby] = useState<Layby | null>(null);
  const [installments, setInstallments] = useState<Installment[]>([]);
  const [searchText, setSearchText] = useState('');
  
  // Create New Layby Form
  const [showCreateModal, setShowCreateModal] = useState(false);
  const [existingCustomers, setExistingCustomers] = useState<any[]>([]);
  const [selectedCustId, setSelectedCustId] = useState<string>('');
  const [clientName, setClientName] = useState('');
  const [clientPhone, setClientPhone] = useState('');
  const [clientEmail, setClientEmail] = useState('');
  const [selectedItems, setSelectedItems] = useState<any[]>([]); // list of products
  const [customDeposit, setCustomDeposit] = useState<string>('');
  const [createDiscountType, setCreateDiscountType] = useState<'percent' | 'fixed'>('percent');
  const [createDiscountValue, setCreateDiscountValue] = useState<string>('');
  const [createFormError, setCreateFormError] = useState<string | null>(null);
  const [allProducts, setAllProducts] = useState<any[]>([]);
  const [itemSearchQuery, setItemSearchQuery] = useState('');
  
  // Active layby discount editing state
  const [showEditDiscount, setShowEditDiscount] = useState(false);
  const [editDiscountType, setEditDiscountType] = useState<'percent' | 'fixed'>('percent');
  const [editDiscountValue, setEditDiscountValue] = useState<string>('');
  const [editDiscountError, setEditDiscountError] = useState<string | null>(null);

  // Add payment states
  const [initialPayMethod, setInitialPayMethod] = useState('Cash');
  const [paymentAmount, setPaymentAmount] = useState('');
  const [paymentError, setPaymentError] = useState<string | null>(null);
  const [payMethod, setPayMethod] = useState('Cash');
  const [customPaymentMethods, setCustomPaymentMethods] = useState<CustomPaymentMethod[]>(() => getCustomPaymentMethods(false));
  const [cashierName, setCashierName] = useState(
    () => (typeof localStorage !== 'undefined' && (localStorage.getItem('logged_in_user_name') || localStorage.getItem('quick_salesperson_name'))) || 'Cashier'
  );
  const [successMsg, setSuccessMsg] = useState('');

  useEffect(() => {
    const syncCustomMethods = () => setCustomPaymentMethods(getCustomPaymentMethods(false));
    syncCustomMethods();
    window.addEventListener('pos_data_updated', syncCustomMethods);
    window.addEventListener('local_db_restored', syncCustomMethods);
    return () => {
      window.removeEventListener('pos_data_updated', syncCustomMethods);
      window.removeEventListener('local_db_restored', syncCustomMethods);
    };
  }, []);

  // Installment receipt & statement modal state variables
  const [activeInstReceipt, setActiveInstReceipt] = useState<any | null>(null);
  const [whatsappPhone, setWhatsappPhone] = useState<string>('');
  const [whatsappSending, setWhatsappSending] = useState(false);
  const [whatsappError, setWhatsappError] = useState<string | null>(null);
  const [whatsappResult, setWhatsappResult] = useState<WhatsAppPdfDispatchResult | null>(null);
  const [lastCompiledLaybyPdf, setLastCompiledLaybyPdf] = useState<{ doc: jsPDF; filename: string; caption: string } | null>(null);

  const [showStatementModal, setShowStatementModal] = useState(false);
  const [statementWhatsappPhone, setStatementWhatsappPhone] = useState('');
  const [statementWhatsappSending, setStatementWhatsappSending] = useState(false);
  const [statementWhatsappError, setStatementWhatsappError] = useState<string | null>(null);
  const [statementWhatsappResult, setStatementWhatsappResult] = useState<WhatsAppPdfDispatchResult | null>(null);
  const [lastCompiledStatementPdf, setLastCompiledStatementPdf] = useState<{ doc: jsPDF; filename: string; caption: string } | null>(null);

  useEffect(() => {
    setWhatsappError(null);
    setWhatsappResult(null);
    setLastCompiledLaybyPdf(null);
  }, [activeInstReceipt?.installmentId]);

  useEffect(() => {
    setShowStatementModal(false);
    setStatementWhatsappError(null);
    setStatementWhatsappResult(null);
    setLastCompiledStatementPdf(null);
  }, [selectedLayby?.id]);

  const getBranchReceiptInfo = (storeId?: string) => {
    const targetId = (storeId || activeStore || '').toLowerCase().trim();
    const branches = getCentralBranches();
    const matched = branches.find((b: any) => String(b.id || '').toLowerCase().trim() === targetId) || branches[0];
    return {
      name: matched?.name || (targetId ? targetId.toUpperCase() : ''),
      location: matched?.location || '',
      phone: matched?.phone || '',
      email: matched?.email || ''
    };
  };

  const getLaybyPricingSummary = (layby: Layby) => {
    const discountAmount = Math.max(0, Number(layby.discount_amount || 0));
    const parsed = parseItems(layby.items_json);
    const itemsSum = Array.isArray(parsed)
      ? parsed.reduce((sum: number, it: any) => sum + (Number(it.unitPrice ?? it.price ?? 0) * Number(it.quantity ?? 1)), 0)
      : 0;
    const rawTotal = Number(layby.total_amount || 0);
    const subtotalAmount =
      Number(layby.subtotal_amount || 0) > 0
        ? Number(layby.subtotal_amount)
        : itemsSum > 0
          ? itemsSum
          : rawTotal + discountAmount;
    const discountType: 'percent' | 'fixed' = layby.discount_type === 'percent' ? 'percent' : 'fixed';
    const discountValue = Number(layby.discount_value ?? discountAmount ?? 0);
    return {
      subtotalAmount,
      discountAmount,
      discountType,
      discountValue,
      totalAmount: rawTotal,
    };
  };

  useEffect(() => {
    if (!selectedLayby) {
      setShowEditDiscount(false);
      setEditDiscountError(null);
      setPaymentError(null);
      return;
    }
    const summary = getLaybyPricingSummary(selectedLayby);
    setEditDiscountType(summary.discountType);
    setEditDiscountValue(summary.discountValue > 0 ? String(summary.discountValue) : '');
    setEditDiscountError(null);
    setPaymentError(null);
  }, [selectedLayby?.id]);

  const compileInstallmentReceipt = (layby: Layby, allInsts: Installment[], targetInst: Installment) => {
    // Sort all installments chronologically to trace progressive balance
    const sortedInsts = [...allInsts].sort((a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime());
    
    let cumulativePaid = 0;
    const targetIndex = sortedInsts.findIndex(x => x.id === targetInst.id);
    
    // Calculate up to target index
    for (let i = 0; i <= targetIndex; i++) {
      cumulativePaid += sortedInsts[i].amount;
    }
    
    const pricing = getLaybyPricingSummary(layby);
    const balanceAfter = layby.total_amount - cumulativePaid;
    const balanceBefore = balanceAfter + targetInst.amount;
    
    return {
      installmentId: targetInst.id,
      laybyId: layby.id,
      storeId: layby.store_id || activeStore,
      customerName: layby.customer_name,
      customerPhone: layby.customer_phone,
      amountPaidThisTime: targetInst.amount,
      previousBalance: balanceBefore,
      newBalance: balanceAfter,
      subtotalAmount: pricing.subtotalAmount,
      discountAmount: pricing.discountAmount,
      totalContractAmount: layby.total_amount,
      totalAmountPaidSoFar: cumulativePaid,
      paymentMethod: targetInst.payment_method,
      receivedBy: targetInst.received_by,
      createdAt: targetInst.created_at,
      items: parseItems(layby.items_json)
    };
  };

  const handleWhatsAppSend = async (phone: string, receiptData: any) => {
    setWhatsappError(null);
    setWhatsappResult(null);

    if (!phone.trim()) {
      setWhatsappError('Please enter a valid WhatsApp phone number.');
      return;
    }
    if (!receiptData) {
      setWhatsappError('No receipt selected to send.');
      return;
    }

    const compiled = generateInstPdfReceipt(receiptData, true);
    if (!compiled) {
      setWhatsappError('Failed to compile layby installment PDF receipt.');
      return;
    }

    const balanceText = receiptData.newBalance <= 0.01
      ? 'FULLY SETTLED'
      : `${settings.currency}${Number(receiptData.newBalance || 0).toFixed(2)} due`;
    const caption = `Layby Receipt #${receiptData.installmentId} (Contract ${receiptData.laybyId}) • Paid: ${settings.currency}${Number(receiptData.amountPaidThisTime || 0).toFixed(2)} • Balance: ${balanceText}`;

    setLastCompiledLaybyPdf({ doc: compiled.doc, filename: compiled.filename, caption });
    setWhatsappSending(true);
    try {
      const result = await dispatchPdfToWhatsApp({
        phone,
        filename: compiled.filename,
        doc: compiled.doc,
        storeName: settings.storeName,
        caption,
      });
      if (!result.success) {
        setWhatsappError(result.error || 'Could not dispatch PDF receipt to WhatsApp.');
        return;
      }
      setWhatsappResult(result);
    } catch (err: any) {
      setWhatsappError(err?.message || 'Unexpected error preparing layby PDF receipt for WhatsApp.');
    } finally {
      setWhatsappSending(false);
    }
  };

  const generateInstPdfReceipt = (
    receiptData: any,
    skipAutoExport: boolean = false
  ): { doc: jsPDF; filename: string } | null => {
    try {
      const currency = settings.currency || 'K';
      const storeTitle = String(settings.storeName || 'Retail POS').toUpperCase();
      const itemsList = Array.isArray(receiptData.items)
        ? receiptData.items.map((it: any) => ({
            name: String(it?.name || 'Item'),
            quantity: Math.max(1, Number(it?.quantity ?? 1) || 1),
            unitPrice: Number(it?.unitPrice ?? it?.price ?? 0) || 0,
          }))
        : [];
      const logoToUse = settings.logoUrl || DEFAULT_COMPANY_LOGO;
      const branchInfo = getBranchReceiptInfo(receiptData.storeId);
      // Dynamically expand physical ticket size
      let ticketHeight = 175 + itemsList.length * 8;
      if (Number(receiptData.discountAmount || 0) > 0) ticketHeight += 10;
      if (logoToUse && !logoToUse.startsWith('data:image/svg+xml')) ticketHeight += 20;
      if (branchInfo.name) ticketHeight += 5;
      if (branchInfo.location) ticketHeight += 5;
      if (branchInfo.phone || branchInfo.email) ticketHeight += 8;
      if (settings.termsAndConditions) {
        ticketHeight += Math.ceil(settings.termsAndConditions.length / 45) * 4 + 10;
      }

      const doc = new jsPDF({
        orientation: 'portrait',
        unit: 'mm',
        format: [80, ticketHeight]
      });

      doc.setFont('times', 'normal');

      let headingOffset = 10;

      // Draw Company Logo picture (skip SVG data URIs that jsPDF cannot rasterize directly)
      if (logoToUse && !logoToUse.startsWith('data:image/svg+xml')) {
        try {
          const imgFormat = logoToUse.startsWith('data:image/jpeg') || logoToUse.startsWith('data:image/jpg') ? 'JPEG' : 'PNG';
          doc.addImage(logoToUse, imgFormat, 32.5, headingOffset, 15, 15);
          headingOffset += 18;
        } catch (err) {
          console.warn("Error rendering logo in PDF, skipping:", err);
          headingOffset += 2;
        }
      }

      // Overall Company Name
      doc.setFont('times', 'bold');
      doc.setFontSize(13);
      doc.text(storeTitle, 40, headingOffset, { align: 'center' });
      headingOffset += 5;

      // Transacting Branch Name & Contact Details
      doc.setFontSize(8.5);
      if (branchInfo.name) {
        doc.setFont('times', 'bold');
        doc.text(`BRANCH: ${branchInfo.name.toUpperCase()}`, 40, headingOffset, { align: 'center' });
        headingOffset += 4;
      }
      doc.setFont('times', 'normal');
      doc.setFontSize(7.5);
      if (branchInfo.location) {
        doc.text(branchInfo.location, 40, headingOffset, { align: 'center' });
        headingOffset += 3.8;
      }
      if (branchInfo.phone) {
        doc.text(`Tel: ${branchInfo.phone}`, 40, headingOffset, { align: 'center' });
        headingOffset += 3.8;
      }
      if (branchInfo.email) {
        doc.text(`Email: ${branchInfo.email}`, 40, headingOffset, { align: 'center' });
        headingOffset += 3.8;
      }

      doc.setFontSize(8);
      if (settings.receiptHeader) {
        doc.text(settings.receiptHeader, 40, headingOffset, { align: 'center' });
        headingOffset += 4.5;
      }

      // TPIN Number
      if (settings.tpin) {
        doc.setFont('times', 'bold');
        doc.text(`TPIN: ${settings.tpin}`, 40, headingOffset, { align: 'center' });
        doc.setFont('times', 'normal');
        headingOffset += 4.5;
      }

      doc.setFont('times', 'bold');
      doc.text('INSTALLMENT PAYMENT RECEIPT', 40, headingOffset, { align: 'center' });
      headingOffset += 5;
      
      doc.setFont('times', 'normal');
      doc.setFontSize(7.5);
      doc.text(`RECEIPT NO: ${receiptData.installmentId || '-'}`, 4, headingOffset); headingOffset += 4;
      doc.text(`CONTRACT ID: ${receiptData.laybyId || '-'}`, 4, headingOffset); headingOffset += 4;
      doc.text(`DATE/TIME: ${new Date(receiptData.createdAt || Date.now()).toLocaleString()}`, 4, headingOffset); headingOffset += 4;
      doc.text(`CUSTOMER: ${receiptData.customerName || 'Customer'}`, 4, headingOffset); headingOffset += 4;
      doc.text(`PHONE: ${receiptData.customerPhone || '-'}`, 4, headingOffset); headingOffset += 4;

      // Divider
      doc.setDrawColor(200);
      doc.setLineWidth(0.2);
      doc.line(4, headingOffset, 76, headingOffset);
      headingOffset += 4;

      // Table Header
      doc.setFont('helvetica', 'bold');
      doc.text('RESERVED ITEM', 4, headingOffset);
      doc.text('QTY', 44, headingOffset, { align: 'center' });
      doc.text('PRICE', 58, headingOffset, { align: 'right' });
      doc.text('TOTAL', 76, headingOffset, { align: 'right' });
      headingOffset += 4;
      doc.setFont('helvetica', 'normal');

      itemsList.forEach((item: any) => {
        const itemY = headingOffset;
        const nameLines = doc.splitTextToSize(item.name, 35);
        doc.text(nameLines, 4, itemY);
        doc.text(String(item.quantity), 44, itemY, { align: 'center' });
        doc.text(`${currency}${item.unitPrice.toFixed(2)}`, 58, itemY, { align: 'right' });
        doc.text(`${currency}${(item.unitPrice * item.quantity).toFixed(2)}`, 76, itemY, { align: 'right' });
        headingOffset += (nameLines.length * 3.5) + 1;
      });

      // Divider
      doc.line(4, headingOffset, 76, headingOffset);
      headingOffset += 5;

      // Outstanding details
      const totalContractVal = Number(receiptData.totalContractAmount || 0);
      const amountPaidNow = Number(receiptData.amountPaidThisTime || 0);
      const totalPaidSoFar = Number(receiptData.totalAmountPaidSoFar || 0);
      const newBalanceVal = Number(receiptData.newBalance || 0);

      if (Number(receiptData.discountAmount || 0) > 0) {
        doc.text('Items Subtotal:', 46, headingOffset, { align: 'right' });
        doc.text(`${currency}${Number(receiptData.subtotalAmount || totalContractVal).toFixed(2)}`, 76, headingOffset, { align: 'right' });
        headingOffset += 4;

        doc.text('Layby Discount:', 46, headingOffset, { align: 'right' });
        doc.text(`-${currency}${Number(receiptData.discountAmount || 0).toFixed(2)}`, 76, headingOffset, { align: 'right' });
        headingOffset += 4;
      }

      doc.text('Total Contract Value:', 46, headingOffset, { align: 'right' });
      doc.text(`${currency}${totalContractVal.toFixed(2)}`, 76, headingOffset, { align: 'right' });
      headingOffset += 4;

      doc.setFont('helvetica', 'bold');
      doc.text('INSTALLMENT PAID:', 46, headingOffset, { align: 'right' });
      doc.text(`${currency}${amountPaidNow.toFixed(2)}`, 76, headingOffset, { align: 'right' });
      headingOffset += 4;
      doc.setFont('helvetica', 'normal');

      doc.text('Total Settled So Far:', 46, headingOffset, { align: 'right' });
      doc.text(`${currency}${totalPaidSoFar.toFixed(2)}`, 76, headingOffset, { align: 'right' });
      headingOffset += 4;

      doc.setFont('helvetica', 'bold');
      doc.text('NEW BALANCE DUE:', 46, headingOffset, { align: 'right' });
      doc.text(`${currency}${newBalanceVal.toFixed(2)}`, 76, headingOffset, { align: 'right' });
      headingOffset += 5;

      // Divider
      doc.line(4, headingOffset, 76, headingOffset);
      headingOffset += 4;

      doc.setFontSize(7);
      doc.text(`Payment Channel: ${receiptData.paymentMethod || 'Cash'}`, 4, headingOffset); headingOffset += 4;
      doc.text(`Served by: ${receiptData.receivedBy || 'Cashier'}`, 4, headingOffset); headingOffset += 4;

      // Render Divider for Footer info
      doc.setDrawColor(200);
      doc.line(4, headingOffset, 76, headingOffset);
      headingOffset += 4.5;

      // Support Terms and Conditions
      if (settings.termsAndConditions) {
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(6.5);
        doc.text('TERMS & CONDITIONS:', 4, headingOffset);
        headingOffset += 3.2;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(6);
        
        const lines = doc.splitTextToSize(settings.termsAndConditions, 72);
        lines.forEach((l: string) => {
          doc.text(l, 4, headingOffset);
          headingOffset += 3.0;
        });
        headingOffset += 2;
      }

      if (settings.receiptFooter) {
        doc.setFont('helvetica', 'italic');
        doc.setFontSize(7.5);
        doc.text(settings.receiptFooter, 40, headingOffset, { align: 'center' });
      }

      const pdfFilename = `Layby_Receipt_${receiptData.installmentId}.pdf`;
      if (!skipAutoExport) {
        exportAndSharePdf(pdfFilename, doc);
      }
      return { doc, filename: pdfFilename };
    } catch (err: any) {
      console.error('Error generating layby PDF receipt:', err);
      return null;
    }
  };

  const generateLaybyStatementPdf = (
    layby: Layby,
    allInsts: Installment[],
    skipAutoExport: boolean = false
  ): { doc: jsPDF; filename: string } | null => {
    try {
      const currency = settings.currency || 'K';
      const storeTitle = String(settings.storeName || 'Retail POS').toUpperCase();
      const branchInfo = getBranchReceiptInfo(layby.store_id);
      const pricing = getLaybyPricingSummary(layby);
      const itemsList = parseItems(layby.items_json);
      const sortedInsts = [...allInsts].sort(
        (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
      );

      const doc = new jsPDF({
        orientation: 'portrait',
        unit: 'mm',
        format: 'a4',
      });

      const ensurePageSpace = (neededMm: number, currentY: number): number => {
        if (currentY + neededMm > 275) {
          doc.addPage();
          return 20;
        }
        return currentY;
      };

      let y = 16;

      // Optional raster logo
      const logoToUse = settings.logoUrl || '';
      if (logoToUse && !logoToUse.startsWith('data:image/svg+xml')) {
        try {
          const imgFormat = logoToUse.startsWith('data:image/jpeg') || logoToUse.startsWith('data:image/jpg') ? 'JPEG' : 'PNG';
          doc.addImage(logoToUse, imgFormat, 15, y - 2, 16, 16);
        } catch {}
      }

      // Company & Branch Header
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(16);
      doc.setTextColor(15, 23, 42);
      doc.text(storeTitle, 105, y, { align: 'center' });
      y += 6;

      doc.setFontSize(9);
      if (branchInfo.name) {
        doc.setTextColor(67, 56, 202);
        doc.text(`BRANCH: ${branchInfo.name.toUpperCase()}`, 105, y, { align: 'center' });
        y += 4.5;
      }

      doc.setFont('helvetica', 'normal');
      doc.setFontSize(8.5);
      doc.setTextColor(71, 85, 105);
      const contactLine = [
        branchInfo.location,
        branchInfo.phone ? `Tel: ${branchInfo.phone}` : '',
        branchInfo.email ? `Email: ${branchInfo.email}` : '',
      ].filter(Boolean).join('  •  ');
      if (contactLine) {
        doc.text(contactLine, 105, y, { align: 'center' });
        y += 4.5;
      }
      if (settings.tpin) {
        doc.setFont('helvetica', 'bold');
        doc.text(`TPIN: ${settings.tpin}`, 105, y, { align: 'center' });
        y += 4.5;
      }

      y += 2;
      doc.setFillColor(15, 23, 42);
      doc.rect(15, y, 180, 9, 'F');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(11);
      doc.setTextColor(255, 255, 255);
      doc.text('LAYBY ACCOUNT STATEMENT & INSTALLMENT HISTORY', 20, y + 6);
      doc.setFontSize(9);
      doc.text(`STATUS: ${String(layby.status || 'PENDING').toUpperCase()}`, 190, y + 6, { align: 'right' });
      y += 14;

      // Client & Contract metadata box
      doc.setFillColor(248, 250, 252);
      doc.setDrawColor(226, 232, 240);
      doc.rect(15, y, 180, 24, 'FD');
      doc.setTextColor(15, 23, 42);
      doc.setFontSize(8.5);

      doc.setFont('helvetica', 'bold');
      doc.text('CONTRACT DETAILS', 19, y + 5.5);
      doc.text('CUSTOMER DETAILS', 110, y + 5.5);

      doc.setFont('helvetica', 'normal');
      doc.text(`Contract ID: ${layby.id}`, 19, y + 11);
      doc.text(`Contract Started: ${new Date(layby.created_at).toLocaleDateString()}`, 19, y + 16);
      doc.text(`Statement Printed: ${new Date().toLocaleString()}`, 19, y + 21);

      doc.text(`Client Name: ${layby.customer_name || 'Customer'}`, 110, y + 11);
      doc.text(`Phone: ${layby.customer_phone || '-'}`, 110, y + 16);
      doc.text(`Email: ${layby.customer_email || '-'}`, 110, y + 21);
      y += 29;

      // Financial Summary Strip
      const boxWidth = 57;
      // Box 1: Contract Value
      doc.setFillColor(248, 250, 252);
      doc.rect(15, y, boxWidth, 18, 'FD');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.5);
      doc.setTextColor(100, 116, 139);
      doc.text('NET CONTRACT VALUE', 18, y + 5.5);
      doc.setFontSize(12);
      doc.setTextColor(15, 23, 42);
      doc.text(`${currency}${Number(layby.total_amount || 0).toFixed(2)}`, 18, y + 12.5);
      if (pricing.discountAmount > 0) {
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7);
        doc.text(`Sub ${currency}${pricing.subtotalAmount.toFixed(2)} | Disc -${currency}${pricing.discountAmount.toFixed(2)}`, 18, y + 16.5);
      }

      // Box 2: Total Paid
      doc.setFillColor(236, 253, 245);
      doc.setDrawColor(167, 243, 208);
      doc.rect(15 + boxWidth + 4.5, y, boxWidth, 18, 'FD');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.5);
      doc.setTextColor(4, 120, 87);
      doc.text('TOTAL SETTLED SO FAR', 18 + boxWidth + 4.5, y + 5.5);
      doc.setFontSize(12);
      doc.text(`${currency}${Number(layby.amount_paid || 0).toFixed(2)}`, 18 + boxWidth + 4.5, y + 12.5);

      // Box 3: Balance Due
      const isSettled = Number(layby.balance_due || 0) <= 0.01;
      doc.setFillColor(isSettled ? 236 : 255, isSettled ? 253 : 241, isSettled ? 245 : 242);
      doc.setDrawColor(isSettled ? 167 : 254, isSettled ? 243 : 205, isSettled ? 208 : 211);
      doc.rect(15 + (boxWidth + 4.5) * 2, y, boxWidth, 18, 'FD');
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(7.5);
      doc.setTextColor(isSettled ? 4 : 190, isSettled ? 120 : 18, isSettled ? 87 : 60);
      doc.text('OUTSTANDING BALANCE', 18 + (boxWidth + 4.5) * 2, y + 5.5);
      doc.setFontSize(12);
      doc.text(
        isSettled ? 'FULLY SETTLED' : `${currency}${Number(layby.balance_due || 0).toFixed(2)}`,
        18 + (boxWidth + 4.5) * 2,
        y + 12.5
      );
      y += 25;

      // Section 1: Reserved Items Table
      y = ensurePageSpace(25, y);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9.5);
      doc.setTextColor(15, 23, 42);
      doc.text('RESERVED STOCK ITEMS', 15, y);
      y += 3;

      doc.setFillColor(241, 245, 249);
      doc.setDrawColor(203, 213, 225);
      doc.rect(15, y, 180, 7, 'FD');
      doc.setFontSize(8);
      doc.text('ITEM DESCRIPTION', 18, y + 4.8);
      doc.text('QTY', 125, y + 4.8, { align: 'center' });
      doc.text('UNIT PRICE', 155, y + 4.8, { align: 'right' });
      doc.text('LINE TOTAL', 192, y + 4.8, { align: 'right' });
      y += 7;

      doc.setFont('helvetica', 'normal');
      itemsList.forEach((it: any) => {
        y = ensurePageSpace(8, y);
        const nameLines = doc.splitTextToSize(String(it.name || 'Item'), 95);
        const rowH = Math.max(6.5, nameLines.length * 4 + 2.5);
        doc.setDrawColor(226, 232, 240);
        doc.line(15, y + rowH, 195, y + rowH);
        doc.setTextColor(30, 41, 59);
        doc.text(nameLines, 18, y + 4.5);
        doc.text(String(it.quantity), 125, y + 4.5, { align: 'center' });
        doc.text(`${currency}${Number(it.unitPrice || 0).toFixed(2)}`, 155, y + 4.5, { align: 'right' });
        doc.text(`${currency}${(Number(it.unitPrice || 0) * Number(it.quantity || 1)).toFixed(2)}`, 192, y + 4.5, { align: 'right' });
        y += rowH;
      });
      y += 8;

      // Section 2: Installment Payment History Ledger
      y = ensurePageSpace(25, y);
      doc.setFont('helvetica', 'bold');
      doc.setFontSize(9.5);
      doc.setTextColor(15, 23, 42);
      doc.text(`INSTALLMENT PAYMENT HISTORY (${sortedInsts.length} PAYMENTS)`, 15, y);
      y += 3;

      doc.setFillColor(241, 245, 249);
      doc.setDrawColor(203, 213, 225);
      doc.rect(15, y, 180, 7, 'FD');
      doc.setFontSize(7.5);
      doc.text('# / RECEIPT', 18, y + 4.8);
      doc.text('DATE & TIME', 52, y + 4.8);
      doc.text('CHANNEL', 92, y + 4.8);
      doc.text('RECEIVED BY', 124, y + 4.8);
      doc.text('PAID', 164, y + 4.8, { align: 'right' });
      doc.text('BALANCE', 192, y + 4.8, { align: 'right' });
      y += 7;

      doc.setFont('helvetica', 'normal');
      if (sortedInsts.length === 0) {
        doc.setTextColor(100, 116, 139);
        doc.text('No installment payments recorded yet.', 18, y + 5.5);
        y += 9;
      } else {
        let runningPaid = 0;
        sortedInsts.forEach((inst, idx) => {
          y = ensurePageSpace(8, y);
          const amt = Number(inst.amount || 0);
          runningPaid += amt;
          const runningBal = Math.max(0, Number((Number(layby.total_amount || 0) - runningPaid).toFixed(2)));
          doc.setDrawColor(226, 232, 240);
          doc.line(15, y + 7, 195, y + 7);
          doc.setTextColor(30, 41, 59);
          doc.text(`#${idx + 1} (${inst.id})`, 18, y + 4.8);
          doc.text(new Date(inst.created_at).toLocaleString(), 52, y + 4.8);
          doc.text(String(inst.payment_method || 'Cash').slice(0, 18), 92, y + 4.8);
          doc.text(String(inst.received_by || 'Cashier').slice(0, 18), 124, y + 4.8);
          doc.setTextColor(4, 120, 87);
          doc.setFont('helvetica', 'bold');
          doc.text(`+${currency}${amt.toFixed(2)}`, 164, y + 4.8, { align: 'right' });
          doc.setTextColor(30, 41, 59);
          doc.setFont('helvetica', 'normal');
          doc.text(`${currency}${runningBal.toFixed(2)}`, 192, y + 4.8, { align: 'right' });
          y += 7;
        });
      }

      y += 8;
      if (settings.termsAndConditions) {
        y = ensurePageSpace(18, y);
        doc.setFont('helvetica', 'bold');
        doc.setFontSize(8);
        doc.setTextColor(71, 85, 105);
        doc.text('TERMS & CONDITIONS:', 15, y);
        y += 4;
        doc.setFont('helvetica', 'normal');
        doc.setFontSize(7.5);
        const termLines = doc.splitTextToSize(settings.termsAndConditions, 180);
        termLines.forEach((line: string) => {
          y = ensurePageSpace(5, y);
          doc.text(line, 15, y);
          y += 3.8;
        });
        y += 3;
      }

      if (settings.receiptFooter) {
        y = ensurePageSpace(10, y);
        doc.setFont('helvetica', 'italic');
        doc.setFontSize(8.5);
        doc.setTextColor(100, 116, 139);
        doc.text(settings.receiptFooter, 105, y + 2, { align: 'center' });
      }

      const filename = `Layby_Statement_${layby.id}.pdf`;
      if (!skipAutoExport) {
        exportAndSharePdf(filename, doc);
      }
      return { doc, filename };
    } catch (err) {
      console.error('Error generating layby statement PDF:', err);
      return null;
    }
  };

  const handleStatementWhatsAppSend = async (phone: string) => {
    if (!selectedLayby) return;
    setStatementWhatsappError(null);
    setStatementWhatsappResult(null);

    if (!phone.trim()) {
      setStatementWhatsappError('Please enter a valid WhatsApp phone number.');
      return;
    }

    const compiled = generateLaybyStatementPdf(selectedLayby, installments, true);
    if (!compiled) {
      setStatementWhatsappError('Failed to compile layby statement PDF.');
      return;
    }

    const currency = settings.currency || 'K';
    const balText = Number(selectedLayby.balance_due || 0) <= 0.01
      ? 'FULLY SETTLED'
      : `${currency}${Number(selectedLayby.balance_due || 0).toFixed(2)} due`;
    const caption = `Layby Statement #${selectedLayby.id} • Paid: ${currency}${Number(selectedLayby.amount_paid || 0).toFixed(2)} • Balance: ${balText}`;

    setLastCompiledStatementPdf({ doc: compiled.doc, filename: compiled.filename, caption });
    setStatementWhatsappSending(true);
    try {
      const result = await dispatchPdfToWhatsApp({
        phone,
        filename: compiled.filename,
        doc: compiled.doc,
        storeName: settings.storeName,
        caption,
      });
      if (!result.success) {
        setStatementWhatsappError(result.error || 'Could not dispatch statement PDF to WhatsApp.');
        return;
      }
      setStatementWhatsappResult(result);
    } catch (err: any) {
      setStatementWhatsappError(err?.message || 'Unexpected error preparing statement PDF.');
    } finally {
      setStatementWhatsappSending(false);
    }
  };

  const loadData = () => {
    const activeBizId = getActiveBusinessId();
    const bizCond = activeBizId ? `business_id = '${sqlEsc(activeBizId)}'` : `(business_id IS NULL OR business_id = '')`;
    const storeWhere = activeStore
      ? `WHERE ${bizCond} AND LOWER(store_id) = '${sqlEsc(activeStore.toLowerCase())}'`
      : `WHERE ${bizCond}`;
    const res = runSql(`SELECT * FROM laybys ${storeWhere} ORDER BY created_at DESC`, 'Layby: Fetch branch layaway customer accounts');
    if (res.success && Array.isArray(res.data)) {
      setLaybys(res.data);
    }
    
    const effectiveStore = activeStore || getActiveStoreId(undefined, activeBizId);
    const effectiveStoreNorm = String(effectiveStore || '').trim().toLowerCase();
    const spAllRes = runSql(`SELECT product_id, store_id, stock, price FROM store_products WHERE ${bizCond}`, 'Layby: Check branch stock map', true);
    const spList = (spAllRes.success && Array.isArray(spAllRes.data)) ? spAllRes.data : [];
    const prodRes = runSql(`SELECT * FROM products WHERE ${bizCond}`, 'Layby: Load stock catalog');
    if (prodRes.success && Array.isArray(prodRes.data)) {
      const branchProds = prodRes.data.map((p: any) => {
        const override = spList.find((sp: any) => Number(sp.product_id) === Number(p.id) && String(sp.store_id || '').trim().toLowerCase() === effectiveStoreNorm);
        const hasAnyBranchRecord = spList.some((sp: any) => Number(sp.product_id) === Number(p.id));
        return {
          ...p,
          price: override !== undefined ? Number(override.price) : Number(p.price || 0),
          stock: override !== undefined ? Number(override.stock) : (hasAnyBranchRecord ? 0 : Number(p.stock || 0))
        };
      }).filter((p: any) => p.stock > 0 || p.is_service === 1);
      setAllProducts(branchProds);
    }

    const custRes = runSql(`SELECT * FROM customers WHERE ${bizCond} ORDER BY name ASC`, 'Layby: Load saved CRM customers');
    if (custRes.success && Array.isArray(custRes.data)) {
      setExistingCustomers(custRes.data);
    }

    if (selectedLayby) {
      const activeId = selectedLayby.id;
      const instRes = runSql(`SELECT * FROM layby_installments WHERE layby_id = '${sqlEsc(activeId)}' AND ${bizCond} ORDER BY created_at DESC`, 'Layby: Fetch payments log');
      if (instRes.success && Array.isArray(instRes.data)) {
        setInstallments(instRes.data);
      }
      
      // refresh active selected layby record from db
      const freshRes = runSql(`SELECT * FROM laybys WHERE id = '${sqlEsc(activeId)}' AND ${bizCond}`, 'Layby: Sync client tracker data');
      if (freshRes.success && Array.isArray(freshRes.data) && freshRes.data.length > 0) {
        setSelectedLayby(freshRes.data[0]);
      }
    }
  };

  useEffect(() => {
    loadData();
    const handleRefresh = () => loadData();
    window.addEventListener('local_db_restored', handleRefresh);
    window.addEventListener('pos_data_updated', handleRefresh);
    return () => {
      window.removeEventListener('local_db_restored', handleRefresh);
      window.removeEventListener('pos_data_updated', handleRefresh);
    };
  }, [selectedLayby?.id, activeStore]);

  const filteredLaybys = laybys.filter(l => 
    l.customer_name.toLowerCase().includes(searchText.toLowerCase()) ||
    l.customer_phone.includes(searchText) ||
    l.id.toLowerCase().includes(searchText.toLowerCase())
  );

  const calculateItemsSubtotal = () => {
    return selectedItems.reduce((sum, item) => sum + (item.price * item.quantity), 0);
  };

  const calculateCreateDiscountAmount = (itemsSubtotal: number) => {
    const parsed = parseFloat(createDiscountValue);
    if (isNaN(parsed) || parsed <= 0 || itemsSubtotal <= 0) return 0;
    if (createDiscountType === 'percent') {
      const clampedPct = Math.min(100, Math.max(0, parsed));
      return Number(((itemsSubtotal * clampedPct) / 100).toFixed(2));
    }
    return Number(Math.min(itemsSubtotal, Math.max(0, parsed)).toFixed(2));
  };

  const calculateGrandTotal = () => {
    const subtotal = calculateItemsSubtotal();
    const disc = calculateCreateDiscountAmount(subtotal);
    return Math.max(0, Number((subtotal - disc).toFixed(2)));
  };

  const filteredProductsToSelect = allProducts.filter(p => {
    const q = itemSearchQuery.toLowerCase().trim();
    if (!q) return true;
    return (
      (p.name && p.name.toLowerCase().includes(q)) ||
      (p.sku && p.sku.toLowerCase().includes(q)) ||
      (p.category && p.category.toLowerCase().includes(q))
    );
  });

  const handleSelectItem = (p: any) => {
    setCreateFormError(null);
    const existsIdx = selectedItems.findIndex(x => x.id === p.id);
    if (existsIdx > -1) {
      const updated = [...selectedItems];
      if (updated[existsIdx].quantity < p.stock) {
        updated[existsIdx].quantity += 1;
        setSelectedItems(updated);
      } else {
        setCreateFormError(`Cannot exceed available warehouse inventory stock (${p.stock} units) for ${p.name}.`);
      }
    } else {
      setSelectedItems([...selectedItems, { ...p, quantity: 1 }]);
    }
  };

  const handleUpdateItemQuantity = (pId: number, delta: number) => {
    setCreateFormError(null);
    setSelectedItems(prev => {
      return prev.map(item => {
        if (item.id === pId) {
          const newQty = item.quantity + delta;
          if (newQty > item.stock) {
            setCreateFormError(`Cannot exceed available warehouse inventory stock (${item.stock} units) for ${item.name}.`);
            return item;
          }
          return newQty > 0 ? { ...item, quantity: newQty } : null;
        }
        return item;
      }).filter(Boolean) as any[];
    });
  };

  const handleRemoveSelectItem = (pId: number) => {
    setSelectedItems(selectedItems.filter(x => x.id !== pId));
  };

  const recordLaybyCompletionOrder = (
    laybyRecord: Layby,
    finalSubtotal: number,
    finalDiscount: number,
    finalTotal: number,
    completedDateIso: string,
    activeBizId: string,
    storeId: string,
    cashier: string
  ) => {
    const bizMatch = activeBizId ? ` AND business_id = '${sqlEsc(activeBizId)}'` : '';
    const orderId = laybyRecord.id;
    const checkOrder = runSql(`SELECT id FROM orders WHERE id = '${sqlEsc(orderId)}'${bizMatch}`);
    if (!checkOrder.success || !checkOrder.data || checkOrder.data.length === 0) {
      runSql(`
        INSERT INTO orders (id, customerId, orderDate, subtotal, tax, discount, total, paymentMethod, status, store_id, performed_by, business_id)
        VALUES (
          '${sqlEsc(orderId)}',
          ${laybyRecord.customer_id || 'NULL'},
          '${completedDateIso}',
          ${finalSubtotal.toFixed(2)},
          0.00,
          ${finalDiscount.toFixed(2)},
          ${finalTotal.toFixed(2)},
          'Layby (Paid in Full)',
          'Completed',
          '${sqlEsc(storeId)}',
          '${sqlEsc(cashier)}',
          '${sqlEsc(activeBizId)}'
        )
      `, `Layby Completion: Log finished sale ${orderId} into orders ledger`);

      if (laybyRecord.items_json) {
        try {
          const items = JSON.parse(laybyRecord.items_json);
          items.forEach((it: any, idx: number) => {
            runSql(`
              INSERT INTO order_items (id, orderId, productId, quantity, unitPrice, business_id, store_id)
              VALUES (
                '${sqlEsc(orderId)}_item_${idx + 1}',
                '${sqlEsc(orderId)}',
                ${it.id || 0},
                ${it.quantity || 1},
                ${it.unitPrice || it.price || 0},
                '${sqlEsc(activeBizId)}',
                '${sqlEsc(storeId)}'
              )
            `);
          });
        } catch (e) {}
      }
    } else {
      runSql(`
        UPDATE orders
        SET status = 'Completed', paymentMethod = 'Layby (Paid in Full)', subtotal = ${finalSubtotal.toFixed(2)}, discount = ${finalDiscount.toFixed(2)}, total = ${finalTotal.toFixed(2)}
        WHERE id = '${sqlEsc(orderId)}'${bizMatch}
      `);
    }

    let parsedLaybyItems: any[] = [];
    try {
      parsedLaybyItems = laybyRecord.items_json ? JSON.parse(laybyRecord.items_json) : [];
    } catch {}
    syncSaleToFirestoreOfflineSafe({
      businessId: activeBizId,
      storeId,
      customerName: laybyRecord.customer_name || 'Walk-In Customer',
      order: {
        id: String(orderId),
        customerId: laybyRecord.customer_id ? Number(laybyRecord.customer_id) : null,
        orderDate: completedDateIso,
        subtotal: finalSubtotal,
        tax: 0,
        discount: finalDiscount,
        total: finalTotal,
        paymentMethod: 'Layby (Paid in Full)',
        status: 'Completed',
        performed_by: cashier,
      },
      items: (Array.isArray(parsedLaybyItems) ? parsedLaybyItems : []).map((it: any, idx: number) => ({
        id: `${orderId}_item_${idx + 1}`,
        productId: Number(it.id || it.productId || 0),
        productName: it.name || '',
        quantity: Number(it.quantity || 1),
        unitPrice: Number(it.unitPrice || it.price || 0),
      })),
    });
  };

  const handleCreateLayby = (e: React.FormEvent) => {
    e.preventDefault();
    setCreateFormError(null);
    if (!clientName || !clientPhone || selectedItems.length === 0) {
      setCreateFormError('Please enter customer details and select at least one product.');
      return;
    }

    const subtotal = calculateItemsSubtotal();
    const discountAmt = calculateCreateDiscountAmount(subtotal);
    const total = Math.max(0, Number((subtotal - discountAmt).toFixed(2)));
    const rawDiscountVal = Math.max(0, parseFloat(createDiscountValue) || 0);

    if (total <= 0) {
      setCreateFormError('Net contract total after discount must be greater than zero.');
      return;
    }

    const parsedCustomDeposit = parseFloat(customDeposit);
    const depositNum = customDeposit.trim() !== '' && !isNaN(parsedCustomDeposit)
      ? parsedCustomDeposit
      : Math.max(0.01, Math.round(total * 0.2 * 100) / 100);
    
    if (depositNum <= 0) {
      setCreateFormError('Security downpayment must be greater than zero.');
      return;
    }

    if (depositNum >= total) {
      setCreateFormError('Downpayment cannot exceed or equal the net contract total! Use the Sale Screen for full upfront payment.');
      return;
    }

    const laybyId = 'LBY-' + Math.floor(1000 + Math.random() * 9000);
    const dateStr = new Date().toISOString();
    const itemsJson = JSON.stringify(selectedItems.map(x => ({ id: x.id, name: x.name, quantity: x.quantity, unitPrice: x.price })));

    // Central CRM Customer Synchronization (accrue loyalty points strictly from Settings)
    const depositPoints = isWalkInCustomerName(clientName)
      ? 0
      : calculateLoyaltyPoints(depositNum, settings.loyaltyRatio);
    const syncedCust = upsertCustomerSync({
      id: selectedCustId ? parseInt(selectedCustId, 10) : undefined,
      name: clientName,
      phone: clientPhone,
      email: clientEmail,
      loyalPointsDelta: depositPoints
    });
    const finalCustId = syncedCust ? syncedCust.id : 100 + Math.floor(Math.random() * 900);

    const activeBizId = getActiveBusinessId();
    const targetBranch = getActiveStoreId(activeStore, activeBizId);
    // Insert layby record with discount metadata, business_id and branch store_id
    const insertLaybySql = `
      INSERT INTO laybys (id, customer_id, customer_name, customer_phone, customer_email, subtotal_amount, discount_amount, discount_type, discount_value, total_amount, deposit_amount, amount_paid, balance_due, status, items_json, store_id, created_at, business_id)
      VALUES (
        '${laybyId}',
        ${finalCustId},
        '${sqlEsc(clientName)}',
        '${sqlEsc(clientPhone)}',
        '${sqlEsc(clientEmail)}',
        ${subtotal.toFixed(2)},
        ${discountAmt.toFixed(2)},
        '${sqlEsc(createDiscountType)}',
        ${rawDiscountVal.toFixed(2)},
        ${total.toFixed(2)},
        ${depositNum.toFixed(2)},
        ${depositNum.toFixed(2)},
        ${(total - depositNum).toFixed(2)},
        'PENDING',
        '${sqlEsc(itemsJson)}',
        '${sqlEsc(targetBranch)}',
        '${dateStr}',
        '${sqlEsc(activeBizId)}'
      )
    `;
    const laybyRes = runSql(insertLaybySql, `Layby: Provision client invoice tracking contract ${laybyId} for branch ${targetBranch}`);
    
    if (laybyRes.success) {
      const activeCashier = localStorage.getItem('logged_in_user_name') || cashierName || 'Cashier';
      const discountNote = discountAmt > 0 ? `, Subtotal: ${settings.currency}${subtotal.toFixed(2)}, Discount: -${settings.currency}${discountAmt.toFixed(2)}` : '';
      logEmployeeAudit('LAYBY', 'Created Layby Contract', `Contract #${laybyId} for ${clientName}${discountNote}, Net Total: ${settings.currency}${total.toFixed(2)}, Deposit: ${settings.currency}${depositNum.toFixed(2)}`, depositNum, targetBranch, activeCashier);

      // Record initial installment using chosen deposit payment method
      const installmentId = 'inst-' + Math.floor(10000 + Math.random() * 90000);
      runSql(`
        INSERT INTO layby_installments (id, layby_id, amount, payment_method, received_by, created_at, business_id, store_id)
        VALUES ('${installmentId}', '${laybyId}', ${depositNum.toFixed(2)}, '${sqlEsc(initialPayMethod)}', '${sqlEsc(activeCashier)}', '${dateStr}', '${sqlEsc(activeBizId)}', '${sqlEsc(targetBranch)}')
      `, `Layby: Log initial security deposit +${settings.currency}${depositNum} via ${initialPayMethod}`);

      // Decrement physical warehouse stock instantly to reserve items in the selected branch
      const bizMatch = activeBizId ? ` AND business_id = '${sqlEsc(activeBizId)}'` : '';
      selectedItems.forEach((x) => {
        if (Number(x.is_service || 0) === 1) return;
        runSql(`UPDATE products SET stock = stock - ${x.quantity} WHERE id = ${x.id}${bizMatch}`, `Layby: Reserve stock item ${x.sku}`);
        const checkSp = runSql(
          `SELECT id FROM store_products WHERE product_id = ${x.id} AND store_id = '${sqlEsc(targetBranch)}'${bizMatch}`,
          'Layby: Check branch stock row',
          true
        );
        if (checkSp.success && Array.isArray(checkSp.data) && checkSp.data.length > 0) {
          runSql(`UPDATE store_products SET stock = stock - ${x.quantity} WHERE product_id = ${x.id} AND store_id = '${sqlEsc(targetBranch)}'${bizMatch}`, `Layby: Reserve branch stock in ${targetBranch}`);
        } else {
          runSql(
            `INSERT INTO store_products (id, product_id, store_id, stock, price, business_id) VALUES ('sp_${x.id}_${sqlEsc(targetBranch)}', ${x.id}, '${sqlEsc(targetBranch)}', ${Math.max(0, Number(x.stock || 0) - x.quantity)}, ${Number(x.price || 0)}, '${sqlEsc(activeBizId)}')`,
            `Layby: Provision branch stock in ${targetBranch}`
          );
        }
      });

      // Clear layout
      const chosenDepositMethod = initialPayMethod;
      setClientName('');
      setClientPhone('');
      setClientEmail('');
      setSelectedCustId('');
      setSelectedItems([]);
      setCustomDeposit('');
      setCreateDiscountType('percent');
      setCreateDiscountValue('');
      setCreateFormError(null);
      setInitialPayMethod('Cash');
      setItemSearchQuery('');
      setShowCreateModal(false);
      syncAllAccountingSystems(`Layby Created #${laybyId}`);
      loadData();
      try {
        window.dispatchEvent(new CustomEvent('pos_sale_completed', {
          detail: { orderId: laybyId, totalAmount: depositNum, paymentMethod: chosenDepositMethod, store_id: targetBranch, type: 'LAYBY_DEPOSIT' }
        }));
        window.dispatchEvent(new Event('pos_data_updated'));
      } catch (e) {}
      persistTablesToStorage();
      setSuccessMsg(`Layby contract ${laybyId} created${discountAmt > 0 ? ` with ${settings.currency}${discountAmt.toFixed(2)} discount` : ''}.`);
      setTimeout(() => setSuccessMsg(''), 4500);
    } else {
      setCreateFormError('Failed registering layby: ' + (laybyRes.error || 'Unknown database error'));
    }
  };

  const handleApplyExistingLaybyDiscount = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedLayby || selectedLayby.status === 'COMPLETED') return;
    setEditDiscountError(null);

    const pricing = getLaybyPricingSummary(selectedLayby);
    const subtotal = pricing.subtotalAmount;
    const rawVal = Math.max(0, parseFloat(editDiscountValue) || 0);
    const newDiscountAmt = editDiscountType === 'percent'
      ? Number(((subtotal * Math.min(100, rawVal)) / 100).toFixed(2))
      : Number(Math.min(subtotal, rawVal).toFixed(2));
    const newTotal = Math.max(0, Number((subtotal - newDiscountAmt).toFixed(2)));

    if (newTotal <= 0) {
      setEditDiscountError('Net contract total after discount must be greater than zero.');
      return;
    }

    if (newTotal < selectedLayby.amount_paid - 0.01) {
      setEditDiscountError(
        `Discount cannot reduce contract total below amount already paid (${settings.currency}${selectedLayby.amount_paid.toFixed(2)}).`
      );
      return;
    }

    const newDue = Math.max(0, Number((newTotal - selectedLayby.amount_paid).toFixed(2)));
    const isCompleted = newDue <= 0.01;
    const finalStatus = isCompleted ? 'COMPLETED' : 'PENDING';
    const activeBizId = getActiveBusinessId();
    const storeId = getActiveStoreId(selectedLayby.store_id || activeStore, activeBizId);
    const bizMatch = activeBizId ? ` AND business_id = '${sqlEsc(activeBizId)}'` : '';

    runSql(`
      UPDATE laybys
      SET subtotal_amount = ${subtotal.toFixed(2)},
          discount_amount = ${newDiscountAmt.toFixed(2)},
          discount_type = '${sqlEsc(editDiscountType)}',
          discount_value = ${rawVal.toFixed(2)},
          total_amount = ${newTotal.toFixed(2)},
          balance_due = ${newDue.toFixed(2)},
          status = '${finalStatus}'
      WHERE id = '${sqlEsc(selectedLayby.id)}'${bizMatch}
    `, `Layby: Update discount on ${selectedLayby.id}`);

    if (isCompleted) {
      recordLaybyCompletionOrder(
        selectedLayby,
        subtotal,
        newDiscountAmt,
        newTotal,
        new Date().toISOString(),
        activeBizId,
        storeId,
        cashierName
      );
    }

    logEmployeeAudit(
      'LAYBY',
      'Updated Layby Discount',
      `Layby #${selectedLayby.id}: Subtotal ${settings.currency}${subtotal.toFixed(2)}, Discount -${settings.currency}${newDiscountAmt.toFixed(2)}, New Total ${settings.currency}${newTotal.toFixed(2)}`,
      newDiscountAmt,
      storeId,
      cashierName
    );

    syncAllAccountingSystems(`Layby Discount Updated #${selectedLayby.id}`);
    loadData();
    persistTablesToStorage();
    window.dispatchEvent(new Event('pos_data_updated'));
    setShowEditDiscount(false);
    setSuccessMsg(
      newDiscountAmt > 0
        ? `Layby discount of ${settings.currency}${newDiscountAmt.toFixed(2)} applied! New contract total: ${settings.currency}${newTotal.toFixed(2)}.`
        : `Layby discount cleared. Contract total restored to ${settings.currency}${newTotal.toFixed(2)}.`
    );
    setTimeout(() => setSuccessMsg(''), 4500);
  };

  const handleAddPayment = (e: React.FormEvent) => {
    e.preventDefault();
    if (!selectedLayby) return;
    setPaymentError(null);

    const payNum = parseFloat(paymentAmount);
    if (isNaN(payNum) || payNum <= 0) {
      setPaymentError('Enter a valid payment amount greater than zero.');
      return;
    }

    if (payNum > selectedLayby.balance_due + 0.01) {
      setPaymentError(`Cannot overpay! Maximum outstanding balance is only ${settings.currency}${selectedLayby.balance_due.toFixed(2)}.`);
      return;
    }

    const dateStr = new Date().toISOString();
    const instId = 'inst-' + Math.floor(10000 + Math.random() * 90000);
    const activeBizId = getActiveBusinessId();
    const storeId = getActiveStoreId(selectedLayby.store_id || activeStore, activeBizId);
    const bizMatch = activeBizId ? ` AND business_id = '${sqlEsc(activeBizId)}'` : '';

    // Record installment
    const addInstSql = `
      INSERT INTO layby_installments (id, layby_id, amount, payment_method, received_by, created_at, business_id, store_id)
      VALUES ('${instId}', '${sqlEsc(selectedLayby.id)}', ${payNum.toFixed(2)}, '${sqlEsc(payMethod)}', '${sqlEsc(cashierName)}', '${dateStr}', '${sqlEsc(activeBizId)}', '${sqlEsc(storeId)}')
    `;
    const instRes = runSql(addInstSql, `Layby: Collect partial payment +${settings.currency}${payNum.toFixed(2)} on invoice ${selectedLayby.id}`);

    if (instRes.success) {
      logEmployeeAudit('LAYBY', 'Recorded Layby Payment', `Layby #${selectedLayby.id}, Payment ${settings.currency}${payNum.toFixed(2)} via ${payMethod}, Customer: ${selectedLayby.customer_name}`, payNum, storeId, cashierName);
      const newPaid = selectedLayby.amount_paid + payNum;
      const newDue = Math.max(0, Number((selectedLayby.total_amount - newPaid).toFixed(2)));
      const isCompleted = newDue <= 0.01;
      const finalStatus = isCompleted ? 'COMPLETED' : 'PENDING';
      const pricing = getLaybyPricingSummary(selectedLayby);

      // Update layby balance
      runSql(`
        UPDATE laybys 
        SET amount_paid = ${newPaid.toFixed(2)}, balance_due = ${newDue.toFixed(2)}, status = '${finalStatus}' 
        WHERE id = '${sqlEsc(selectedLayby.id)}'${bizMatch}
      `, 'Layby: Update client installment statements');

      if (isCompleted) {
        recordLaybyCompletionOrder(
          selectedLayby,
          pricing.subtotalAmount,
          pricing.discountAmount,
          pricing.totalAmount,
          dateStr,
          activeBizId,
          storeId,
          cashierName
        );
      }
      persistTablesToStorage();

      // Sync customer profile and loyalty points into central CRM database using Settings ratio
      const installmentPoints = isWalkInCustomerName(selectedLayby.customer_name)
        ? 0
        : calculateLoyaltyPoints(payNum, settings.loyaltyRatio);
      upsertCustomerSync({
        id: selectedLayby.customer_id ?? undefined,
        name: selectedLayby.customer_name,
        phone: selectedLayby.customer_phone,
        email: selectedLayby.customer_email,
        loyalPointsDelta: installmentPoints
      });

      // Double-entry record for the incoming payment asset
      const txId = `tx_layby_pay_${Math.floor(100 + Math.random() * 900)}`;
      const resolvedPay = resolvePaymentMethodBucket(payMethod);
      const clearingAccountId = resolvedPay.clearingAccountId;
      let channel = 'CASH';
      if (payMethod === 'MTN Mobile Money') {
        channel = 'MTN_MOMO';
      } else if (payMethod === 'Airtel Money') {
        channel = 'AIRTEL_MONEY';
      } else if (payMethod === 'Credit Card') {
        channel = 'CARD_VISA';
      } else if (payMethod !== 'Cash') {
        channel = `CUSTOM_${payMethod.toUpperCase().replace(/[^A-Z0-9]+/g, '_')}`;
      }

      const storeTerminalCode = storeId.toUpperCase();
      runSql(`
        INSERT INTO transactions (id, idempotency_key, pos_terminal_id, channel, provider_reference, amount, fee_amount, status, narration, created_at, business_id, store_id)
        VALUES ('${txId}', 'idemp-${txId}', 'POS-${storeTerminalCode}-01', '${channel}', 'POS-LAYBY-REF-${sqlEsc(selectedLayby.id)}', ${payNum.toFixed(4)}, 0.00, 'SUCCESS', 'Layby installment client payment ${sqlEsc(selectedLayby.id)}', '${dateStr}', '${sqlEsc(activeBizId)}', '${sqlEsc(storeId)}')
      `, 'Double Entry: Record layby installment');

      runSql(`
        INSERT INTO ledger_entries (id, transaction_id, account_id, type, amount, created_at, business_id, store_id)
        VALUES ('le_${txId}_deb', '${txId}', '${clearingAccountId}', 'DEBIT', ${payNum.toFixed(4)}, '${dateStr}', '${sqlEsc(activeBizId)}', '${sqlEsc(storeId)}')
      `, 'Double Entry: Debit asset clearing');

      runSql(`
        INSERT INTO ledger_entries (id, transaction_id, account_id, type, amount, created_at, business_id, store_id)
        VALUES ('le_${txId}_cre_merch', '${txId}', 'merchant-wallet-account-uuid', 'CREDIT', ${payNum.toFixed(4)}, '${dateStr}', '${sqlEsc(activeBizId)}', '${sqlEsc(storeId)}')
      `, 'Double Entry: Credit customer liability settlement');

      setPaymentAmount('');
      setSuccessMsg('Payment successfully registered and journaled into Double-Entry Ledger!');
      setTimeout(() => setSuccessMsg(''), 4000);

      const newReceipt = {
        installmentId: instId,
        laybyId: selectedLayby.id,
        storeId: selectedLayby.store_id || activeStore,
        customerName: selectedLayby.customer_name,
        customerPhone: selectedLayby.customer_phone,
        amountPaidThisTime: payNum,
        previousBalance: selectedLayby.balance_due,
        newBalance: newDue,
        subtotalAmount: pricing.subtotalAmount,
        discountAmount: pricing.discountAmount,
        totalContractAmount: selectedLayby.total_amount,
        totalAmountPaidSoFar: newPaid,
        paymentMethod: payMethod,
        receivedBy: cashierName,
        createdAt: dateStr,
        items: parseItems(selectedLayby.items_json)
      };
      setActiveInstReceipt(newReceipt);
      setWhatsappPhone(selectedLayby.customer_phone || '');

      syncAllAccountingSystems(`Layby Installment #${instId}`);
      loadData();
      try {
        window.dispatchEvent(new CustomEvent('pos_sale_completed', {
          detail: { orderId: selectedLayby.id, totalAmount: payNum, paymentMethod: payMethod, store_id: selectedLayby.store_id || activeStore, type: 'LAYBY_PAYMENT' }
        }));
        window.dispatchEvent(new Event('pos_data_updated'));
      } catch (e) {}
      persistTablesToStorage();
    }
  };

  const parseItems = (itemsJson: string) => {
    try {
      const parsed = JSON.parse(itemsJson);
      if (!Array.isArray(parsed)) return [];
      return parsed.map((it: any) => ({
        ...it,
        name: String(it?.name || 'Item'),
        quantity: Math.max(1, Number(it?.quantity ?? 1) || 1),
        unitPrice: Number(it?.unitPrice ?? it?.price ?? 0) || 0,
      }));
    } catch {
      return [];
    }
  };

  const handlePrintLaybyReceipt = () => {
    if (!selectedLayby) return;
    setActiveInstReceipt(null);
    setStatementWhatsappPhone(selectedLayby.customer_phone || '');
    setStatementWhatsappError(null);
    setStatementWhatsappResult(null);
    setShowStatementModal(true);
    generateLaybyStatementPdf(selectedLayby, installments, false);
  };

  return (
    <div className="flex-1 flex overflow-hidden print:overflow-visible print:block flex-col bg-slate-50 relative">
      
      {/* Module Title Header area */}
      <div className="px-5 py-4 bg-white border-b border-slate-200 flex flex-wrap justify-between items-center gap-3">
        <div className="flex items-center gap-2.5">
          <div className="p-2 bg-indigo-50 text-indigo-600 rounded-xl">
            <Coins size={20} />
          </div>
          <div>
            <h2 className="text-md font-bold text-slate-800">Layby System Dashboard</h2>
            <p className="text-[11px] text-slate-400 font-semibold uppercase tracking-wider">Client Instalment Payment Tracker</p>
          </div>
        </div>

        <div className="flex items-center gap-2 w-full sm:w-auto">
          {/* Option dropdown trigger */}
          <div className="relative">
            <button
              onClick={() => setShowSaleOptions(prev => !prev)}
              className="flex items-center gap-1.5 px-4 py-2 bg-indigo-600 hover:bg-indigo-700 active:bg-indigo-800 text-white rounded-lg text-xs font-bold shadow-xs cursor-pointer tracking-wider uppercase flex items-center"
            >
              <ShoppingBag size={14} className="mr-1" />
              ANOTHER SALE
            </button>

            <AnimatePresence>
              {showSaleOptions && (
                <>
                  {/* Invisible overlay backdrop click-away */}
                  <div className="absolute inset-0 z-40" onClick={() => setShowSaleOptions(false)} />
                  
                  <motion.div
                    initial={{ opacity: 0, y: 10 }}
                    animate={{ opacity: 1, y: 0 }}
                    exit={{ opacity: 0, y: 10 }}
                    className="absolute right-0 mt-2 w-56 bg-white border border-slate-200 rounded-xl shadow-xl p-2.5 z-55 flex flex-col gap-1.5 text-left"
                    style={{ position: 'absolute', top: '100%', right: 0 }}
                  >
                    <span className="text-[9px] uppercase font-extrabold text-slate-400 block px-2.5 mb-1 font-mono">Counter Utilities</span>
                    <button
                      type="button"
                      onClick={() => {
                        setShowSaleOptions(false);
                        onTriggerSalesCounterAction?.('camera');
                      }}
                      className="w-full text-left font-semibold text-xs text-slate-700 hover:bg-slate-50 p-2 rounded-lg flex items-center gap-2 cursor-pointer transition-colors"
                    >
                      <Camera size={14} className="text-emerald-500" />
                      <span>Camera Barcode Scan</span>
                    </button>
                    <button
                      type="button"
                      onClick={() => {
                        setShowSaleOptions(false);
                        onTriggerSalesCounterAction?.('cashup');
                      }}
                      className="w-full text-left font-semibold text-xs text-slate-700 hover:bg-slate-50 p-2 rounded-lg flex items-center gap-2 cursor-pointer transition-colors"
                    >
                      <Activity size={14} className="text-amber-500" />
                      <span>EOD Cash Up reconciler</span>
                    </button>
                  </motion.div>
                </>
              )}
            </AnimatePresence>
          </div>

          {/* Create new layby */}
          <button
            onClick={() => setShowCreateModal(true)}
            className="flex items-center gap-1.5 px-4 py-2 bg-emerald-600 active:bg-emerald-700 text-white rounded-lg text-xs font-bold shadow-xs cursor-pointer tracking-wider"
          >
            <UserPlus size={14} />
            CREATE NEW LAYBY
          </button>
        </div>
      </div>

      <div className="flex-1 flex flex-col md:flex-row overflow-hidden">
        
        {/* LEFTSIDE BAR: CLIENTS LAYBY LIST */}
        <div className={`w-full md:w-5/12 bg-white border-r border-slate-200 flex-col overflow-hidden ${
          selectedLayby ? 'hidden md:flex' : 'flex-1 md:flex flex'
        }`}>
          
          {/* Keyword search filter */}
          <div className="p-3.5 border-b border-slate-100 relative">
            <Search size={15} className="absolute left-6.5 top-1/2 -translate-y-1/2 text-slate-400" />
            <input
              type="text"
              value={searchText}
              onChange={(e) => setSearchText(e.target.value)}
              placeholder="Search customers name, phone or LBY#..."
              className="w-full pl-9 pr-4 py-1.5 bg-slate-100 border-none focus:bg-white focus:ring-2 focus:ring-indigo-500 rounded-lg text-xs font-semibold text-slate-700"
            />
          </div>

          <div className="flex-1 overflow-y-auto divide-y divide-slate-100">
            {filteredLaybys.length === 0 ? (
              <div className="p-8 text-center text-slate-400 text-xs font-semibold">
                No active layby statements found matching your filter keyword.
              </div>
            ) : (
              filteredLaybys.map((lay, idx) => {
                const isCompleted = lay.status === 'COMPLETED';
                const percentPaid = lay.total_amount > 0 ? Math.round((lay.amount_paid / lay.total_amount) * 100) : 0;

                return (
                  <div
                    key={`${lay.id}-${idx}`}
                    onClick={() => setSelectedLayby(lay)}
                    className={`p-4 hover:bg-slate-50 transition-all cursor-pointer relative flex flex-col gap-2 ${
                      selectedLayby?.id === lay.id ? 'bg-indigo-50/70 border-l-4 border-l-indigo-600' : ''
                    }`}
                  >
                    <div className="flex justify-between items-start">
                      <div>
                        <h4 className="text-xs font-bold text-slate-800">{lay.customer_name}</h4>
                        <p className="text-[10px] text-slate-400 font-mono mt-0.5">{lay.id} • {new Date(lay.created_at).toLocaleDateString()}</p>
                      </div>
                      <span className={`text-[9px] font-extrabold uppercase px-2 py-0.5 rounded-full ${
                        isCompleted 
                          ? 'bg-emerald-100 text-emerald-800' 
                          : 'bg-amber-100 text-amber-800 animate-pulse'
                      }`}>
                        {lay.status}
                      </span>
                    </div>

                    <div className="flex justify-between items-center text-[11px] font-mono mt-1">
                      <div className="text-slate-500 font-sans">
                        Paid: <strong className="text-emerald-600 font-mono">{settings.currency}{lay.amount_paid.toFixed(2)}</strong>
                      </div>
                      {Number(lay.discount_amount || 0) > 0 && (
                        <div className="text-[10px] font-sans font-bold text-indigo-600 bg-indigo-50 px-1.5 py-0.5 rounded">
                          Disc: -{settings.currency}{Number(lay.discount_amount || 0).toFixed(2)}
                        </div>
                      )}
                      <div className="text-slate-500 font-sans">
                        Due: <strong className="text-rose-500 font-mono">{settings.currency}{lay.balance_due.toFixed(2)}</strong>
                      </div>
                    </div>

                    {/* Miniature ProgressBar */}
                    <div className="w-full bg-slate-200 h-1.5 rounded-full overflow-hidden mt-1">
                      <div 
                        className={`h-full rounded-full transition-all ${isCompleted ? 'bg-emerald-500' : 'bg-indigo-600'}`} 
                        style={{ width: `${percentPaid}%` }}
                      ></div>
                    </div>
                  </div>
                );
              })
            )}
          </div>
        </div>

        {/* RIGHTSIDE DETAIL DISPLAY PANEL */}
        <div className={`flex-1 bg-slate-50 overflow-y-auto p-3 sm:p-5 pb-16 flex-col gap-4 ${
          selectedLayby ? 'flex' : 'hidden md:flex'
        }`}>
          
          {selectedLayby ? (
            <div className="flex flex-col gap-4">
              
              {/* Back button for mobile view */}
              <div className="md:hidden flex items-center mb-1">
                <button
                  type="button"
                  onClick={() => setSelectedLayby(null)}
                  className="flex items-center gap-1.5 px-3 py-1.5 bg-white border border-slate-200 text-slate-700 hover:bg-slate-100 rounded-lg text-xs font-extrabold shadow-xs cursor-pointer"
                >
                  <ArrowRight size={14} className="rotate-180" />
                  <span>← Back to Laybys List</span>
                </button>
              </div>

              {/* Customer Profile Summary banner */}
              <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-xs">
                <div className="flex justify-between items-start flex-wrap gap-2">
                  <div>
                    <span className="text-[9px] text-indigo-600 font-bold tracking-wider uppercase bg-indigo-50 px-2 py-0.5 rounded-md">CONTRACT LEDGER RECORD</span>
                    <h3 className="text-base font-extrabold text-slate-800 mt-1">{selectedLayby.customer_name}</h3>
                    
                    <div className="flex items-center gap-4 text-xs text-slate-500 mt-2 font-semibold">
                      <div className="flex items-center gap-1">
                        <Phone size={12} className="text-slate-400" />
                        <span>{selectedLayby.customer_phone}</span>
                      </div>
                      {selectedLayby.customer_email && (
                        <div className="flex items-center gap-1">
                          <Mail size={12} className="text-slate-400" />
                          <span>{selectedLayby.customer_email}</span>
                        </div>
                      )}
                    </div>
                  </div>

                  <div className="flex items-center gap-1 bg-slate-100 py-1.5 px-3 rounded-lg text-xs font-bold text-slate-700">
                    <Calendar size={13} className="text-slate-500" />
                    <span>Started: {new Date(selectedLayby.created_at).toLocaleDateString()}</span>
                  </div>
                </div>

                {/* Overall finance stats segment */}
                {(() => {
                  const activePricing = getLaybyPricingSummary(selectedLayby);
                  return (
                    <>
                      <div className="grid grid-cols-3 gap-3 border-t border-slate-100 mt-4 pt-4 text-center">
                        <div className="bg-slate-50 rounded-lg p-2.5">
                          <p className="text-[10px] text-slate-400 font-bold uppercase">Total Contract Value</p>
                          <p className="text-sm font-extrabold font-mono text-slate-700 mt-1">{settings.currency}{selectedLayby.total_amount.toFixed(2)}</p>
                          {activePricing.discountAmount > 0 && (
                            <p className="text-[10px] font-bold text-indigo-600 font-mono mt-0.5">
                              Sub {settings.currency}{activePricing.subtotalAmount.toFixed(2)} • Disc -{settings.currency}{activePricing.discountAmount.toFixed(2)}
                            </p>
                          )}
                        </div>
                        <div className="bg-emerald-50 text-emerald-800 rounded-lg p-2.5">
                          <p className="text-[10px] text-emerald-600 font-bold uppercase">Settled Payments</p>
                          <p className="text-sm font-extrabold font-mono mt-1">{settings.currency}{selectedLayby.amount_paid.toFixed(2)}</p>
                        </div>
                        <div className={`rounded-lg p-2.5 ${selectedLayby.status === 'COMPLETED' ? 'bg-emerald-50 text-emerald-800' : 'bg-rose-50 text-rose-800 animate-pulse'}`}>
                          <p className="text-[10px] font-bold uppercase">Outstanding Balance</p>
                          <p className="text-sm font-extrabold font-mono mt-1">{settings.currency}{selectedLayby.balance_due.toFixed(2)}</p>
                        </div>
                      </div>

                      {selectedLayby.status !== 'COMPLETED' && (
                        <div className="mt-3 pt-3 border-t border-slate-100">
                          <div className="flex items-center justify-between gap-2">
                            <span className="text-[10px] font-extrabold uppercase tracking-wider text-slate-500 flex items-center gap-1">
                              <Percent size={12} className="text-indigo-600" />
                              Contract Discount {activePricing.discountAmount > 0 ? `(-${settings.currency}${activePricing.discountAmount.toFixed(2)})` : '(None)'}
                            </span>
                            <button
                              type="button"
                              onClick={() => {
                                setEditDiscountError(null);
                                setShowEditDiscount(prev => !prev);
                              }}
                              className="px-2.5 py-1 bg-indigo-50 hover:bg-indigo-100 text-indigo-700 border border-indigo-200 rounded-md text-[10px] font-extrabold uppercase cursor-pointer"
                            >
                              {showEditDiscount ? 'Close' : activePricing.discountAmount > 0 ? 'Edit Discount' : 'Apply Discount'}
                            </button>
                          </div>

                          {showEditDiscount && (
                            <form onSubmit={handleApplyExistingLaybyDiscount} className="mt-2.5 p-3 bg-slate-50 border border-slate-200 rounded-xl flex flex-col gap-2.5">
                              {editDiscountError && (
                                <div className="p-2 bg-rose-50 border border-rose-200 rounded-lg text-[11px] font-bold text-rose-700">
                                  {editDiscountError}
                                </div>
                              )}
                              <div className="flex flex-wrap items-center justify-between gap-2">
                                <span className="text-[10px] font-bold text-slate-500">
                                  Items Subtotal: <strong className="font-mono text-slate-800">{settings.currency}{activePricing.subtotalAmount.toFixed(2)}</strong>
                                </span>
                                <div className="flex bg-white p-0.5 rounded-lg border border-slate-200">
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditDiscountType('percent');
                                      setEditDiscountValue('');
                                    }}
                                    className={`px-2 py-0.5 text-[10px] font-black rounded-md cursor-pointer ${
                                      editDiscountType === 'percent' ? 'bg-indigo-600 text-white' : 'text-slate-500 hover:text-slate-800'
                                    }`}
                                  >
                                    % Percent
                                  </button>
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditDiscountType('fixed');
                                      setEditDiscountValue('');
                                    }}
                                    className={`px-2 py-0.5 text-[10px] font-black rounded-md cursor-pointer ${
                                      editDiscountType === 'fixed' ? 'bg-indigo-600 text-white' : 'text-slate-500 hover:text-slate-800'
                                    }`}
                                  >
                                    Fixed ({settings.currency})
                                  </button>
                                </div>
                              </div>
                              <div className="flex flex-wrap items-center gap-2">
                                <input
                                  type="number"
                                  min="0"
                                  step="any"
                                  max={editDiscountType === 'percent' ? 100 : activePricing.subtotalAmount}
                                  value={editDiscountValue}
                                  onChange={(e) => {
                                    setEditDiscountError(null);
                                    setEditDiscountValue(e.target.value);
                                  }}
                                  placeholder={editDiscountType === 'percent' ? 'Discount % (e.g. 10)' : `Discount amount (${settings.currency})`}
                                  className="flex-1 min-w-[140px] px-3 py-1.5 text-xs font-bold font-mono bg-white border border-slate-200 rounded-lg text-slate-800"
                                />
                                <button
                                  type="submit"
                                  className="px-3.5 py-1.5 bg-indigo-600 hover:bg-indigo-700 text-white text-xs font-extrabold rounded-lg cursor-pointer uppercase"
                                >
                                  Save Discount
                                </button>
                                {activePricing.discountAmount > 0 && (
                                  <button
                                    type="button"
                                    onClick={() => {
                                      setEditDiscountValue('0');
                                    }}
                                    className="px-2.5 py-1.5 bg-rose-50 hover:bg-rose-100 text-rose-700 border border-rose-200 text-xs font-bold rounded-lg cursor-pointer"
                                  >
                                    Zero
                                  </button>
                                )}
                              </div>
                            </form>
                          )}
                        </div>
                      )}
                    </>
                  );
                })()}
              </div>

              {/* Items details breakdown */}
              <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-xs">
                <h4 className="text-xs font-extrabold text-slate-800 uppercase tracking-wider mb-3 flex items-center gap-1.5">
                  <ShoppingBag size={14} className="text-slate-505" />
                  Reserved Warehouse Stock Items (Reserved On Hold)
                </h4>

                <div className="overflow-x-auto divide-y divide-slate-100">
                  {parseItems(selectedLayby.items_json).map((item: any, idx: number) => (
                    <div key={idx} className="py-2.5 flex justify-between items-center text-xs">
                      <div className="font-bold text-slate-700">
                        {item.name}
                        <span className="text-slate-400 font-medium ml-1.5">x{item.quantity}</span>
                      </div>
                      <div className="font-mono text-slate-500 text-right">
                        <div>{settings.currency}{(item.unitPrice * item.quantity).toFixed(2)}</div>
                        <div className="text-[10px] text-slate-400">({settings.currency}{item.unitPrice.toFixed(2)} ea)</div>
                      </div>
                    </div>
                  ))}
                </div>
              </div>

              {/* Collect installment payment ledger form */}
              {selectedLayby.status !== 'COMPLETED' ? (
                <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-xs">
                  <h4 className="text-xs font-extrabold text-slate-800 uppercase tracking-wider mb-3">Collect Installment Payment</h4>
                  
                  {successMsg && (
                    <div className="p-3 bg-emerald-100 text-emerald-800 text-xs font-bold rounded-lg mb-3">
                      {successMsg}
                    </div>
                  )}

                  {paymentError && (
                    <div className="p-3 bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold rounded-lg mb-3">
                      {paymentError}
                    </div>
                  )}

                  <form onSubmit={handleAddPayment} className="flex flex-wrap gap-3 items-end">
                    <div className="flex-1 min-w-[150px] flex flex-col gap-1.5">
                      <label className="text-[10px] text-slate-400 font-extrabold uppercase">Payment Amount ({settings.currency})</label>
                      <input
                        type="number"
                        step="0.01"
                        value={paymentAmount}
                        onChange={(e) => {
                          setPaymentError(null);
                          setPaymentAmount(e.target.value);
                        }}
                        placeholder={`e.g. ${selectedLayby.balance_due}`}
                        className="px-3 py-1.5 text-xs font-bold bg-slate-50 border border-slate-200 focus:bg-white rounded-lg w-full text-slate-800"
                      />
                    </div>

                    <div className="w-[170px] flex flex-col gap-1.5">
                      <label className="text-[10px] text-slate-400 font-extrabold uppercase">Option Channel</label>
                      <select
                        value={payMethod}
                        onChange={(e) => setPayMethod(e.target.value)}
                        className="px-3 py-1.5 text-xs font-bold bg-slate-50 border border-slate-200 rounded-lg w-full text-slate-800"
                      >
                        <option value="Cash">Cash Counter</option>
                        <option value="Airtel Money">Airtel Money</option>
                        <option value="MTN Mobile Money">MTN Mobile Money</option>
                        <option value="Credit Card">Credit Card / Bank</option>
                        {customPaymentMethods.map(cm => (
                          <option key={cm.id} value={cm.name}>{cm.name}</option>
                        ))}
                      </select>
                    </div>

                    <button
                      type="submit"
                      className="px-4 py-2 bg-indigo-600 active:bg-indigo-700 text-white font-bold text-xs rounded-lg shadow-xs cursor-pointer tracking-wider shrink-0"
                    >
                      RECORD CONTRIBUTION
                    </button>
                  </form>
                </div>
              ) : (
                <div className="bg-emerald-100 border border-emerald-200 rounded-xl p-4 text-center text-emerald-800 font-bold text-xs">
                  ✓ CUSTOMER ACCOUNT FULLY SETTLED AND COMPLETED! RETAIL ITEMS ARE READY FOR HANDOVER.
                </div>
              )}

              {/* Installments Ledger Statement History */}
              <div className="bg-white border border-slate-200 rounded-xl p-4 shadow-xs">
                <div className="flex justify-between items-center mb-3">
                  <h4 className="text-xs font-extrabold text-slate-800 uppercase tracking-wider flex items-center gap-1.5">
                    <Receipt size={14} className="text-slate-400" />
                    Receipt Statement & Installment History
                  </h4>
                  
                  <button
                    onClick={handlePrintLaybyReceipt}
                    className="flex items-center gap-1 px-3 py-1.5 border border-slate-250 hover:bg-slate-50 rounded-lg text-xs font-bold text-slate-600 cursor-pointer"
                  >
                    <Printer size={12} />
                    Print Statement PDF
                  </button>
                </div>

                <div className="divide-y divide-slate-100 max-h-48 overflow-y-auto">
                  {installments.length === 0 ? (
                    <div className="py-4 text-center text-slate-400 text-xs">
                      No payments associated with this layby id.
                    </div>
                  ) : (
                    installments.map((inst, index) => (
                      <div key={inst.id} className="py-2.5 flex justify-between items-center text-xs">
                        <div>
                          <p className="font-bold text-slate-700">Payment Contribution #{installments.length - index}</p>
                          <p className="text-[10px] text-slate-400 font-semibold uppercase">{inst.payment_method} • Received by {inst.received_by}</p>
                        </div>
                        <div className="flex items-center gap-2">
                          <div className="text-right">
                            <p className="font-mono font-bold text-emerald-600">+{settings.currency}{inst.amount.toFixed(2)}</p>
                            <p className="text-[10px] text-slate-400">{new Date(inst.created_at).toLocaleDateString()}</p>
                          </div>
                          <button
                            type="button"
                            onClick={() => {
                              const rcpt = compileInstallmentReceipt(selectedLayby, installments, inst);
                              setActiveInstReceipt(rcpt);
                              setWhatsappPhone(rcpt.customerPhone || '');
                            }}
                            className="p-1.5 text-slate-400 hover:text-indigo-600 rounded bg-slate-50 hover:bg-indigo-50 border border-slate-100 cursor-pointer transition-all flex items-center justify-center"
                            title="Print/Share Payment Receipt with New Balance"
                          >
                            <Printer size={12} />
                          </button>
                        </div>
                      </div>
                    ))
                  )}
                </div>
              </div>

            </div>
          ) : (
            <div className="flex flex-col items-center justify-center text-slate-400 h-96 gap-2">
              <Users size={32} className="stroke-1 animate-pulse" />
              <p className="text-sm font-semibold">Select a layby customer to view active installment logs.</p>
            </div>
          )}

        </div>
      </div>

      {/* CREATE NEW LAYBY CLIENT POPUP MODAL */}
      <AnimatePresence>
        {showCreateModal && (
          <div className="absolute inset-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 overflow-y-auto">
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-2xl overflow-hidden flex flex-col max-h-[85vh]"
            >
              <div className="p-4 bg-slate-900 text-white font-bold text-sm tracking-wider flex justify-between items-center shrink-0">
                <span>CREATE NEW INSTALLMENT CLIENT CONTRACT</span>
                <button onClick={() => setShowCreateModal(false)} className="hover:text-amber-400 font-extrabold cursor-pointer">✕</button>
              </div>

              <form onSubmit={handleCreateLayby} className="p-5 overflow-y-auto flex flex-col gap-4">
                
                {/* Customer input info mapping */}
                <div className="bg-slate-50 p-3 rounded-lg flex flex-col gap-3 border border-slate-200">
                  <div className="flex flex-col gap-1">
                    <label className="text-[10px] text-indigo-600 font-extrabold uppercase tracking-wider flex items-center justify-between">
                      <span>Select Existing CRM Customer</span>
                      <span className="text-[9px] text-slate-400 font-normal">Or type custom details below</span>
                    </label>
                    <select
                      value={selectedCustId}
                      onChange={(e) => {
                        const val = e.target.value;
                        setSelectedCustId(val);
                        if (val) {
                          const found = existingCustomers.find((c: any) => c.id === parseInt(val));
                          if (found) {
                            setClientName(found.name || '');
                            setClientPhone(found.phone || '');
                            setClientEmail(found.email || '');
                          }
                        }
                      }}
                      className="px-3 py-1.5 text-xs font-bold bg-white border border-slate-300 rounded-md focus:ring-2 focus:ring-indigo-500 text-slate-800 cursor-pointer"
                    >
                      <option value="">-- [Optional] Select Registered CRM Customer --</option>
                      {existingCustomers.map((c: any) => (
                        <option key={c.id} value={c.id}>
                          {c.name} ({c.phone || 'No phone'} | {c.loyalPoints || 0} pts)
                        </option>
                      ))}
                    </select>
                  </div>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3">
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] text-slate-400 font-bold uppercase">Customer Full Name</label>
                      <input
                        type="text"
                        value={clientName}
                        onChange={(e) => setClientName(e.target.value)}
                        required
                        placeholder="e.g. Jane Mwansa"
                        className="px-3 py-1.5 text-xs font-semibold bg-white border border-slate-200 rounded-md focus:ring-2 focus:ring-indigo-500"
                      />
                    </div>
                    <div className="flex flex-col gap-1">
                      <label className="text-[10px] text-slate-400 font-bold uppercase">Customer Mobile Phone</label>
                      <input
                        type="tel"
                        value={clientPhone}
                        onChange={(e) => setClientPhone(e.target.value)}
                        required
                        placeholder="+260 977 XX XX XX"
                        className="px-3 py-1.5 text-xs font-semibold bg-white border border-slate-200 rounded-md focus:ring-2 focus:ring-indigo-500"
                      />
                    </div>
                    <div className="col-span-1 sm:col-span-2 flex flex-col gap-1">
                      <label className="text-[10px] text-slate-400 font-bold uppercase">Customer Email (Optional)</label>
                      <input
                        type="email"
                        value={clientEmail}
                        onChange={(e) => setClientEmail(e.target.value)}
                        placeholder="client@mail.zm"
                        className="px-3 py-1.5 text-xs font-semibold bg-white border border-slate-200 rounded-md focus:ring-2 focus:ring-indigo-500"
                      />
                    </div>
                  </div>
                </div>

                {/* Warehouse Product Search & Selector */}
                <div className="flex flex-col gap-2">
                  <div className="flex justify-between items-center">
                    <h4 className="text-xs font-extrabold text-slate-700 uppercase tracking-wider flex items-center gap-1.5">
                      <ShoppingBag size={14} className="text-indigo-600" />
                      <span>Select Reserve Items</span>
                    </h4>
                    <span className="text-[10px] text-slate-400 font-semibold font-mono">
                      {filteredProductsToSelect.length} product(s) available
                    </span>
                  </div>

                  {/* Search Bar Input */}
                  <div className="relative">
                    <Search size={14} className="absolute left-3 top-1/2 -translate-y-1/2 text-slate-400" />
                    <input
                      type="text"
                      value={itemSearchQuery}
                      onChange={(e) => setItemSearchQuery(e.target.value)}
                      placeholder="Search items by name, SKU, or category..."
                      className="w-full pl-8 pr-8 py-1.5 text-xs bg-slate-50 border border-slate-200 rounded-lg focus:outline-hidden focus:ring-2 focus:ring-indigo-500 focus:bg-white font-medium"
                    />
                    {itemSearchQuery && (
                      <button
                        type="button"
                        onClick={() => setItemSearchQuery('')}
                        className="absolute right-2.5 top-1/2 -translate-y-1/2 text-slate-400 hover:text-slate-600 text-xs font-bold"
                      >
                        ✕
                      </button>
                    )}
                  </div>

                  {/* Filtered Product Selector Grid */}
                  <div className="max-h-40 overflow-y-auto border border-slate-200 rounded-lg bg-slate-50 p-1.5 flex flex-wrap gap-1.5">
                    {filteredProductsToSelect.length === 0 ? (
                      <div className="w-full text-center py-4 text-xs text-slate-400 font-medium">
                        No matching warehouse items found for "{itemSearchQuery}"
                      </div>
                    ) : (
                      filteredProductsToSelect.map(p => {
                        const selectedQty = selectedItems.find(x => x.id === p.id)?.quantity || 0;
                        const isSelected = selectedQty > 0;
                        return (
                          <button
                            key={p.id}
                            type="button"
                            onClick={() => handleSelectItem(p)}
                            className={`px-2.5 py-1.5 text-[11px] font-bold border rounded-lg transition-all text-left flex items-center gap-2 cursor-pointer shadow-3xs ${
                              isSelected
                                ? 'bg-indigo-50 border-indigo-300 text-indigo-700 ring-1 ring-indigo-400'
                                : 'bg-white hover:bg-slate-100 border-slate-200 text-slate-800'
                            }`}
                          >
                            <div className="flex flex-col">
                              <span className="font-bold truncate max-w-[150px]">{p.name}</span>
                              <span className="text-[9px] text-slate-400 font-mono">{p.sku} • Stock: {p.stock}</span>
                            </div>
                            <span className="ml-auto font-mono text-emerald-600 font-extrabold">{settings.currency}{p.price.toFixed(2)}</span>
                            {selectedQty > 0 && (
                              <span className="bg-indigo-600 text-white text-[9px] font-black px-1.5 py-0.5 rounded-full">
                                x{selectedQty}
                              </span>
                            )}
                          </button>
                        );
                      })
                    )}
                  </div>
                </div>

                {/* Selected checkout cart list */}
                {selectedItems.length > 0 && (
                  <div className="border border-slate-200 rounded-lg p-2.5 bg-slate-50/80 flex flex-col gap-1.5 max-h-36 overflow-y-auto">
                    <span className="text-[10px] text-slate-400 font-extrabold uppercase tracking-wider">
                      Selected Items in Contract ({selectedItems.length})
                    </span>
                    {selectedItems.map((sat) => (
                      <div key={sat.id} className="flex justify-between items-center text-xs text-slate-700 bg-white p-1.5 rounded-md border border-slate-150">
                        <div className="flex flex-col">
                          <span className="font-bold text-slate-800">{sat.name}</span>
                          <span className="text-[9.5px] font-mono text-slate-400">{settings.currency}{sat.price.toFixed(2)} each</span>
                        </div>
                        <div className="flex items-center gap-3">
                          {/* Quantity adjustments */}
                          <div className="flex items-center gap-1 bg-slate-100 rounded border border-slate-200 px-1 py-0.5">
                            <button
                              type="button"
                              onClick={() => handleUpdateItemQuantity(sat.id, -1)}
                              className="w-4 h-4 text-xs font-black text-slate-600 hover:text-indigo-600 flex items-center justify-center cursor-pointer"
                            >
                              -
                            </button>
                            <span className="font-mono text-xs font-extrabold px-1 text-slate-800">{sat.quantity}</span>
                            <button
                              type="button"
                              onClick={() => handleUpdateItemQuantity(sat.id, 1)}
                              className="w-4 h-4 text-xs font-black text-slate-600 hover:text-indigo-600 flex items-center justify-center cursor-pointer"
                            >
                              +
                            </button>
                          </div>

                          <span className="font-mono font-bold text-slate-900 w-16 text-right">
                            {settings.currency}{(sat.price * sat.quantity).toFixed(2)}
                          </span>

                          <button
                            type="button"
                            onClick={() => handleRemoveSelectItem(sat.id)}
                            className="text-rose-500 hover:text-rose-700 font-bold text-[11px] px-1 cursor-pointer"
                          >
                            ✕
                          </button>
                        </div>
                      </div>
                    ))}
                  </div>
                )}

                {createFormError && (
                  <div className="p-2.5 bg-rose-50 border border-rose-200 text-rose-700 text-xs font-bold rounded-lg">
                    {createFormError}
                  </div>
                )}

                {/* Layby Discount Control */}
                {selectedItems.length > 0 && (() => {
                  const itemsSubtotal = calculateItemsSubtotal();
                  const discountAmt = calculateCreateDiscountAmount(itemsSubtotal);
                  return (
                    <div className="bg-slate-50 border border-slate-200 rounded-lg p-3 flex flex-col gap-2">
                      <div className="flex justify-between items-center gap-2">
                        <span className="text-[10px] text-slate-500 font-extrabold uppercase flex items-center gap-1">
                          <Percent size={12} className="text-indigo-600" />
                          Apply Layby Discount (Optional)
                        </span>
                        <div className="flex bg-white p-0.5 rounded-lg border border-slate-200">
                          <button
                            type="button"
                            onClick={() => {
                              setCreateDiscountType('percent');
                              setCreateDiscountValue('');
                            }}
                            className={`px-2 py-0.5 text-[9.5px] font-black rounded-md cursor-pointer transition-all ${
                              createDiscountType === 'percent' ? 'bg-indigo-600 text-white' : 'text-slate-500 hover:text-slate-800'
                            }`}
                          >
                            % Percent
                          </button>
                          <button
                            type="button"
                            onClick={() => {
                              setCreateDiscountType('fixed');
                              setCreateDiscountValue('');
                            }}
                            className={`px-2 py-0.5 text-[9.5px] font-black rounded-md cursor-pointer transition-all ${
                              createDiscountType === 'fixed' ? 'bg-indigo-600 text-white' : 'text-slate-500 hover:text-slate-800'
                            }`}
                          >
                            Fixed ({settings.currency})
                          </button>
                        </div>
                      </div>
                      <div className="flex items-center gap-2">
                        <input
                          type="number"
                          min="0"
                          step="any"
                          max={createDiscountType === 'percent' ? 100 : itemsSubtotal}
                          placeholder={createDiscountType === 'percent' ? 'Enter discount percentage (e.g. 10)' : `Enter discount amount (${settings.currency})`}
                          value={createDiscountValue}
                          onChange={(e) => {
                            setCreateFormError(null);
                            const maxLimit = createDiscountType === 'percent' ? 100 : itemsSubtotal;
                            const raw = e.target.value;
                            if (raw === '') {
                              setCreateDiscountValue('');
                              return;
                            }
                            const clamped = Math.min(maxLimit, Math.max(0, parseFloat(raw) || 0));
                            setCreateDiscountValue(String(clamped));
                          }}
                          className="flex-1 px-2.5 py-1.5 text-xs font-bold font-mono bg-white border border-slate-200 rounded-md focus:outline-hidden focus:ring-2 focus:ring-indigo-500 text-slate-800"
                        />
                        {discountAmt > 0 && (
                          <button
                            type="button"
                            onClick={() => setCreateDiscountValue('')}
                            className="px-2.5 py-1.5 bg-rose-50 text-rose-600 border border-rose-200 rounded-md text-[10px] font-bold hover:bg-rose-100 cursor-pointer"
                          >
                            Clear
                          </button>
                        )}
                      </div>
                    </div>
                  );
                })()}

                {/* Totals & Downpayment amount input */}
                <div className="bg-slate-900 text-white p-3.5 rounded-lg flex flex-col sm:flex-row justify-between items-center gap-3">
                  <div className="text-center sm:text-left">
                    {calculateCreateDiscountAmount(calculateItemsSubtotal()) > 0 && (
                      <div className="text-[10px] font-mono text-slate-300 mb-0.5">
                        Subtotal: {settings.currency}{calculateItemsSubtotal().toFixed(2)} • Disc: <span className="text-rose-400">-{settings.currency}{calculateCreateDiscountAmount(calculateItemsSubtotal()).toFixed(2)}</span>
                      </div>
                    )}
                    <p className="text-[10px] text-slate-400 font-mono uppercase font-semibold">Total Contract Value</p>
                    <p className="text-lg font-mono font-extrabold text-emerald-400">{settings.currency}{calculateGrandTotal().toFixed(2)}</p>
                  </div>

                  <div className="flex flex-col sm:flex-row gap-2.5 w-full sm:w-auto">
                    <div className="flex flex-col gap-1 w-full sm:w-[170px]">
                      <label className="text-[9px] text-slate-350 font-sans uppercase">Security Downpayment ({settings.currency})</label>
                      <input
                        type="number"
                        step="0.01"
                        value={customDeposit}
                        onChange={(e) => {
                          setCreateFormError(null);
                          setCustomDeposit(e.target.value);
                        }}
                        placeholder={`Min: ${(calculateGrandTotal() * 0.2).toFixed(2)}`}
                        className="px-2 py-1.5 text-xs bg-slate-800 text-white rounded-md border border-slate-700 font-bold focus:outline-hidden text-center"
                      />
                    </div>
                    <div className="flex flex-col gap-1 w-full sm:w-[170px]">
                      <label className="text-[9px] text-slate-350 font-sans uppercase">Deposit Channel</label>
                      <select
                        value={initialPayMethod}
                        onChange={(e) => setInitialPayMethod(e.target.value)}
                        className="px-2 py-1.5 text-xs bg-slate-800 text-white rounded-md border border-slate-700 font-bold focus:outline-hidden cursor-pointer"
                      >
                        <option value="Cash">Cash Counter</option>
                        <option value="Airtel Money">Airtel Money</option>
                        <option value="MTN Mobile Money">MTN Mobile Money</option>
                        <option value="Credit Card">Credit Card / Bank</option>
                        {customPaymentMethods.map(cm => (
                          <option key={cm.id} value={cm.name}>{cm.name}</option>
                        ))}
                      </select>
                    </div>
                  </div>
                </div>

                <div className="flex justify-end gap-3 shrink-0 pt-2 border-t border-slate-100">
                  <button
                    type="button"
                    onClick={() => {
                      setCreateFormError(null);
                      setShowCreateModal(false);
                    }}
                    className="px-4 py-2 bg-slate-105 rounded-lg text-xs font-bold text-slate-600 hover:bg-slate-200 cursor-pointer"
                  >
                    CANCEL
                  </button>
                  <button
                    type="submit"
                    className="px-4 py-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-xs font-bold shadow-xs cursor-pointer tracking-wider"
                  >
                     PROVISION CONTRACT
                  </button>
                </div>

              </form>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* INSTALMENT RECEIPT CONFIRMATION MODAL */}
      <AnimatePresence>
        {activeInstReceipt && (
          <div className="absolute inset-0 print:static print:bg-white print:p-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50 overflow-y-auto print:overflow-visible">
            <motion.div
              initial={{ scale: 0.95, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.95, opacity: 0 }}
              className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-sm overflow-hidden print:overflow-visible print:shadow-none print:border-0 print:max-w-full print:transform-none flex flex-col"
            >
              <div className="p-3.5 bg-emerald-600 text-white font-bold text-xs tracking-wider flex justify-between items-center shrink-0 uppercase font-sans print:hidden">
                <span className="flex items-center gap-1.5">
                  <CheckCircle size={14} />
                  Installment Recorded Successfully
                </span>
                <button 
                  onClick={() => setActiveInstReceipt(null)} 
                  className="hover:text-amber-300 hover:bg-emerald-700/50 px-2 py-1 rounded font-extrabold cursor-pointer transition-colors"
                >
                  ✕
                </button>
              </div>

              <div className="p-4 print:p-0 flex flex-col gap-3 text-left overflow-y-auto print:overflow-visible max-h-[75vh] print:max-h-none">
                <div className="text-center pb-2 border-b border-dashed border-slate-200">
                  <p className="text-[10px] text-slate-400 font-extrabold uppercase tracking-wider">Installment Contribution Receipt</p>
                  <p className="text-[10px] font-mono text-slate-500 mt-0.5 font-bold">{activeInstReceipt.installmentId}</p>
                </div>

                {/* Simulated Paper Invoice Ticket */}
                <div className="bg-slate-50 border border-slate-200 rounded-xl p-3.5 flex flex-col gap-2.5 font-sans shadow-sm document-print-section">
                  <div className="text-center border-b border-slate-200 pb-1.5 flex flex-col items-center gap-0.5">
                    {(settings.logoUrl || DEFAULT_COMPANY_LOGO) && (
                      <img src={settings.logoUrl || DEFAULT_COMPANY_LOGO} alt="Company Logo" className="max-h-10 object-contain mb-1" referrerPolicy="no-referrer" />
                    )}
                    <h5 className="font-extrabold text-[12px] text-slate-800 uppercase tracking-tight">{settings.storeName}</h5>
                    {(() => {
                      const bInfo = getBranchReceiptInfo(activeInstReceipt.storeId);
                      return (
                        <>
                          {bInfo.name && (
                            <span className="text-[9px] font-bold text-indigo-800 uppercase">Branch: {bInfo.name}</span>
                          )}
                          {bInfo.location && (
                            <span className="text-[8.5px] text-slate-600">{bInfo.location}</span>
                          )}
                          {(bInfo.phone || bInfo.email) && (
                            <span className="text-[8px] text-slate-500 font-mono">
                              {[bInfo.phone ? `Tel: ${bInfo.phone}` : '', bInfo.email].filter(Boolean).join(' | ')}
                            </span>
                          )}
                        </>
                      );
                    })()}
                    {settings.tpin && (
                      <span className="text-[8px] font-bold text-slate-500 font-mono tracking-wider">TPIN: {settings.tpin}</span>
                    )}
                    <p className="text-[9px] text-slate-500 mt-0.5">{settings.receiptHeader || 'Retail POS Counter Services'}</p>
                  </div>

                  <div className="grid grid-cols-2 gap-x-2 gap-y-1 text-[10px] text-slate-600 border-b border-slate-100 pb-2">
                    <div>
                      <span className="text-[8px] text-slate-450 font-semibold block uppercase">Contract ID</span>
                      <strong className="text-slate-700 font-mono">{activeInstReceipt.laybyId}</strong>
                    </div>
                    <div className="text-right">
                      <span className="text-[8px] text-slate-450 font-semibold block uppercase">Date Time</span>
                      <strong className="text-slate-700 font-mono">{new Date(activeInstReceipt.createdAt).toLocaleString()}</strong>
                    </div>
                    <div>
                      <span className="text-[8px] text-slate-450 font-semibold block uppercase">Client Profile</span>
                      <strong className="text-indigo-650">{activeInstReceipt.customerName}</strong>
                    </div>
                    <div className="text-right">
                      <span className="text-[8px] text-slate-450 font-semibold block uppercase">Contact Line</span>
                      <strong className="text-slate-700 font-mono">{activeInstReceipt.customerPhone}</strong>
                    </div>
                  </div>

                  {/* Reserved items lists */}
                  <div>
                    <span className="text-[8px] text-slate-400 font-black block uppercase mb-1">Contract Reserved Items</span>
                    <div className="flex flex-col gap-1 max-h-24 overflow-y-auto divide-y divide-slate-100">
                      {activeInstReceipt.items.map((it: any, i: number) => (
                        <div key={i} className="flex justify-between items-center text-[10px] pt-1 text-slate-650">
                          <span>{it.name} x{it.quantity}</span>
                          <span className="font-mono text-slate-500">{settings.currency}{(Number(it.unitPrice ?? it.price ?? 0) * Number(it.quantity ?? 1)).toFixed(2)}</span>
                        </div>
                      ))}
                    </div>
                  </div>

                  {/* Financial calculations & the BRAND NEW BALANCE */}
                  <div className="border-t border-slate-200 pt-2 flex flex-col gap-1 text-[11px]">
                    {Number(activeInstReceipt.discountAmount || 0) > 0 && (
                      <>
                        <div className="flex justify-between items-center text-[10px] text-slate-550">
                          <span>Items Subtotal:</span>
                          <span className="font-mono font-semibold text-slate-700">{settings.currency}{Number(activeInstReceipt.subtotalAmount || activeInstReceipt.totalContractAmount).toFixed(2)}</span>
                        </div>
                        <div className="flex justify-between items-center text-[10px] text-rose-600 font-bold">
                          <span>Layby Discount:</span>
                          <span className="font-mono">-{settings.currency}{Number(activeInstReceipt.discountAmount || 0).toFixed(2)}</span>
                        </div>
                      </>
                    )}
                    <div className="flex justify-between items-center text-[10px] text-slate-550">
                      <span>Total Contract Value:</span>
                      <span className="font-mono font-bold text-slate-700">{settings.currency}{Number(activeInstReceipt.totalContractAmount || 0).toFixed(2)}</span>
                    </div>

                    <div className="flex justify-between items-center bg-emerald-50 text-emerald-800 px-2 py-1 rounded-lg border border-dashed border-emerald-250 my-1">
                      <span className="text-[10px] font-black uppercase">Installment Paid:</span>
                      <strong className="font-mono text-[12px] font-black text-emerald-700">+{settings.currency}{Number(activeInstReceipt.amountPaidThisTime || 0).toFixed(2)}</strong>
                    </div>

                    <div className="flex justify-between items-center text-[10px] text-slate-550">
                      <span>Cumulative Settled So Far:</span>
                      <span className="font-mono font-semibold text-slate-700">{settings.currency}{Number(activeInstReceipt.totalAmountPaidSoFar || 0).toFixed(2)}</span>
                    </div>

                    <div className="flex justify-between items-center text-[10px] text-slate-550 border-b border-slate-100 pb-0.5">
                      <span>Previous Outstanding Balance:</span>
                      <span className="font-mono font-semibold text-slate-505">{settings.currency}{Number(activeInstReceipt.previousBalance || 0).toFixed(2)}</span>
                    </div>

                    <div className={`flex justify-between items-center px-2 py-1.5 rounded-lg mt-1 ${activeInstReceipt.newBalance <= 0.01 ? 'bg-emerald-100 text-emerald-900 border border-emerald-300' : 'bg-red-50 text-rose-950 border border-rose-150'}`}>
                      <span className="text-[10px] font-extrabold uppercase">NEW OUTSTANDING BALANCE:</span>
                      <strong className="font-mono text-[13px] font-black text-rose-700">
                        {activeInstReceipt.newBalance <= 0.01 ? '✓ FULLY SETTLED' : `${settings.currency}${Number(activeInstReceipt.newBalance || 0).toFixed(2)}`}
                      </strong>
                    </div>
                  </div>

                  {settings.termsAndConditions && (
                    <div className="border-t border-dashed border-slate-200 pt-2 pb-1 text-[8px] font-sans text-slate-500 leading-normal">
                      <span className="font-extrabold uppercase text-slate-600 block mb-0.5">Terms & Conditions</span>
                      <p className="whitespace-pre-line font-mono">{settings.termsAndConditions}</p>
                    </div>
                  )}

                  <div className="text-[8px] text-slate-400 font-medium text-center mt-0.5 border-t border-slate-150 pt-1.5 font-mono">
                    Channel: {activeInstReceipt.paymentMethod} | Served By: {activeInstReceipt.receivedBy}
                  </div>
                </div>

                {/* WhatsApp Share Form */}
                <div className="bg-indigo-50 border border-indigo-150 rounded-xl p-2.5 flex flex-col gap-1.5 print:hidden">
                  <div className="flex items-center gap-1.5 select-none text-[9px] text-indigo-800 font-extrabold uppercase">
                    <span>📱 Send PDF Receipt via WhatsApp</span>
                  </div>
                  
                  <div className="flex gap-2">
                    <input
                      type="tel"
                      value={whatsappPhone}
                      onChange={(e) => { setWhatsappPhone(e.target.value); setWhatsappError(null); }}
                      placeholder="e.g. +260977XXXXXX"
                      className="flex-1 bg-white border border-slate-200 rounded-lg px-2 py-1 text-xs text-slate-800 font-semibold focus:outline-indigo-500 font-mono"
                    />
                    <button
                      type="button"
                      disabled={whatsappSending}
                      onClick={() => handleWhatsAppSend(whatsappPhone, activeInstReceipt)}
                      className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded-lg text-[10px] font-black cursor-pointer transition-colors shadow-3xs uppercase inline-flex items-center gap-1"
                    >
                      <Send size={10} />
                      {whatsappSending ? 'Preparing...' : 'Send PDF'}
                    </button>
                  </div>

                  {whatsappError && (
                    <p className="text-[10px] font-bold text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-2 py-1">
                      {whatsappError}
                    </p>
                  )}

                  {whatsappResult && whatsappResult.success && (
                    <div className="bg-white border border-emerald-200 rounded-lg p-2 flex flex-col gap-1.5 text-[10px]">
                      <span className="font-bold text-emerald-800">
                        {whatsappResult.mode === 'cloud_api'
                          ? `✓ PDF (${whatsappResult.filename}) sent directly to +${whatsappResult.phone} on WhatsApp.`
                          : `✓ PDF Receipt (${whatsappResult.filename}) ready for +${whatsappResult.phone}.`}
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {whatsappResult.whatsappUrl && (
                          <a
                            href={whatsappResult.whatsappUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="px-2 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded font-black uppercase inline-flex items-center gap-1"
                          >
                            <Send size={9} /> Open Customer WhatsApp
                          </a>
                        )}
                        {whatsappResult.canShareFile && lastCompiledLaybyPdf && (
                          <button
                            type="button"
                            onClick={() => sharePdfFileDirectly(lastCompiledLaybyPdf.filename, lastCompiledLaybyPdf.doc, lastCompiledLaybyPdf.caption)}
                            className="px-2 py-1 bg-indigo-600 hover:bg-indigo-700 text-white rounded font-black uppercase cursor-pointer inline-flex items-center gap-1"
                          >
                            <Share2 size={9} /> Share PDF File
                          </button>
                        )}
                        {whatsappResult.pdfUrl && (
                          <a
                            href={whatsappResult.pdfUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded font-bold inline-flex items-center gap-1"
                          >
                            <Download size={9} /> View PDF
                          </a>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Action buttons */}
                <div className="grid grid-cols-3 gap-2 mt-1 print:hidden">
                  <button
                    type="button"
                    onClick={() => generateInstPdfReceipt(activeInstReceipt)}
                    className="flex items-center justify-center gap-1 py-1.5 px-2 border border-slate-250 hover:bg-slate-50 text-slate-700 rounded-lg text-[10px] font-black cursor-pointer transition-all uppercase"
                  >
                    <Download size={11} className="text-slate-500" />
                    PDF
                  </button>
                  <button
                    type="button"
                    onClick={() => safeSystemPrint()}
                    className="flex items-center justify-center gap-1 py-1.5 px-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-[10px] font-black cursor-pointer transition-all uppercase"
                  >
                    <Printer size={11} />
                    Print
                  </button>
                  <button
                    type="button"
                    onClick={() => setActiveInstReceipt(null)}
                    className="py-1.5 px-2 bg-slate-900 hover:bg-slate-850 text-white rounded-lg text-[10px] font-black tracking-wider text-center cursor-pointer shadow-3xs transition-all uppercase"
                  >
                    Close
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

      {/* LAYBY ACCOUNT STATEMENT PDF & PRINT PREVIEW MODAL */}
      <AnimatePresence>
        {showStatementModal && selectedLayby && (
          <div className="fixed inset-0 print:static print:bg-white print:p-0 bg-slate-900/60 backdrop-blur-xs flex items-center justify-center p-4 z-50">
            <motion.div
              initial={{ scale: 0.94, opacity: 0 }}
              animate={{ scale: 1, opacity: 1 }}
              exit={{ scale: 0.94, opacity: 0 }}
              className="bg-white rounded-2xl border border-slate-200 shadow-2xl w-full max-w-lg overflow-hidden print:overflow-visible print:shadow-none print:border-0 print:max-w-full print:max-h-none print:transform-none flex flex-col max-h-[90vh]"
            >
              <div className="p-3.5 bg-slate-900 text-white font-bold text-xs tracking-wider flex justify-between items-center print:hidden">
                <span className="flex items-center gap-1.5">
                  <Receipt size={15} />
                  Layby Account Statement ({selectedLayby.id})
                </span>
                <button
                  type="button"
                  onClick={() => setShowStatementModal(false)}
                  className="hover:text-amber-300 px-2 py-1 rounded font-extrabold cursor-pointer transition-colors"
                >
                  ✕
                </button>
              </div>

              <div className="p-4 print:p-0 flex flex-col gap-3 text-left overflow-y-auto print:overflow-visible">
                {(() => {
                  const pricing = getLaybyPricingSummary(selectedLayby);
                  const branchInfo = getBranchReceiptInfo(selectedLayby.store_id);
                  const statementItems = parseItems(selectedLayby.items_json);
                  const chronoInsts = [...installments].sort(
                    (a, b) => new Date(a.created_at).getTime() - new Date(b.created_at).getTime()
                  );
                  let runningPaid = 0;

                  return (
                    <div className="bg-slate-50 border border-slate-200 rounded-xl p-4 flex flex-col gap-3 font-sans shadow-sm document-print-section">
                      <div className="text-center border-b border-slate-200 pb-2 flex flex-col items-center gap-0.5">
                        {(settings.logoUrl || DEFAULT_COMPANY_LOGO) && (
                          <img src={settings.logoUrl || DEFAULT_COMPANY_LOGO} alt="Company Logo" className="max-h-10 object-contain mb-1" referrerPolicy="no-referrer" />
                        )}
                        <h5 className="font-extrabold text-[13px] text-slate-900 uppercase tracking-tight">{settings.storeName}</h5>
                        {branchInfo.name && (
                          <span className="text-[9px] font-bold text-indigo-800 uppercase">Branch: {branchInfo.name}</span>
                        )}
                        {branchInfo.location && (
                          <span className="text-[8.5px] text-slate-600">{branchInfo.location}</span>
                        )}
                        {(branchInfo.phone || branchInfo.email) && (
                          <span className="text-[8px] text-slate-500 font-mono">
                            {[branchInfo.phone ? `Tel: ${branchInfo.phone}` : '', branchInfo.email].filter(Boolean).join(' | ')}
                          </span>
                        )}
                        {settings.tpin && (
                          <span className="text-[8px] font-bold text-slate-500 font-mono">TPIN: {settings.tpin}</span>
                        )}
                        <p className="text-[10px] font-black text-slate-800 uppercase tracking-wider mt-1">
                          LAYBY ACCOUNT STATEMENT
                        </p>
                      </div>

                      <div className="grid grid-cols-2 gap-2 text-[10px] text-slate-600 border-b border-slate-200 pb-2">
                        <div>
                          <span className="text-[8px] text-slate-400 font-bold uppercase block">Contract ID</span>
                          <strong className="font-mono text-slate-800">{selectedLayby.id} ({selectedLayby.status})</strong>
                        </div>
                        <div className="text-right">
                          <span className="text-[8px] text-slate-400 font-bold uppercase block">Statement Date</span>
                          <strong className="font-mono text-slate-800">{new Date().toLocaleDateString()}</strong>
                        </div>
                        <div>
                          <span className="text-[8px] text-slate-400 font-bold uppercase block">Customer</span>
                          <strong className="text-slate-800">{selectedLayby.customer_name}</strong>
                        </div>
                        <div className="text-right">
                          <span className="text-[8px] text-slate-400 font-bold uppercase block">Phone</span>
                          <strong className="font-mono text-slate-800">{selectedLayby.customer_phone}</strong>
                        </div>
                      </div>

                      <div className="grid grid-cols-3 gap-2 text-center">
                        <div className="bg-white border border-slate-200 rounded-lg p-2">
                          <span className="text-[8px] text-slate-400 font-bold uppercase block">Net Total</span>
                          <strong className="text-[11px] font-mono text-slate-800">{settings.currency}{Number(selectedLayby.total_amount || 0).toFixed(2)}</strong>
                          {pricing.discountAmount > 0 && (
                            <span className="block text-[8px] text-rose-600 font-mono">Disc -{settings.currency}{pricing.discountAmount.toFixed(2)}</span>
                          )}
                        </div>
                        <div className="bg-emerald-50 border border-emerald-200 rounded-lg p-2">
                          <span className="text-[8px] text-emerald-700 font-bold uppercase block">Total Paid</span>
                          <strong className="text-[11px] font-mono text-emerald-800">{settings.currency}{Number(selectedLayby.amount_paid || 0).toFixed(2)}</strong>
                        </div>
                        <div className="bg-rose-50 border border-rose-200 rounded-lg p-2">
                          <span className="text-[8px] text-rose-700 font-bold uppercase block">Balance Due</span>
                          <strong className="text-[11px] font-mono text-rose-800">
                            {selectedLayby.balance_due <= 0.01 ? 'SETTLED' : `${settings.currency}${Number(selectedLayby.balance_due || 0).toFixed(2)}`}
                          </strong>
                        </div>
                      </div>

                      <div>
                        <span className="text-[8px] text-slate-400 font-black uppercase block mb-1">Reserved Items</span>
                        <div className="divide-y divide-slate-200 bg-white border border-slate-200 rounded-lg px-2.5 py-1">
                          {statementItems.map((it: any, i: number) => (
                            <div key={i} className="flex justify-between items-center text-[10px] py-1 text-slate-700">
                              <span>{it.name} x{it.quantity}</span>
                              <span className="font-mono">{settings.currency}{(Number(it.unitPrice || 0) * Number(it.quantity || 1)).toFixed(2)}</span>
                            </div>
                          ))}
                        </div>
                      </div>

                      <div>
                        <span className="text-[8px] text-slate-400 font-black uppercase block mb-1">Installment Ledger ({chronoInsts.length})</span>
                        <div className="divide-y divide-slate-200 bg-white border border-slate-200 rounded-lg px-2.5 py-1">
                          {chronoInsts.length === 0 ? (
                            <p className="text-[10px] text-slate-400 py-2 text-center">No installment payments recorded.</p>
                          ) : (
                            chronoInsts.map((inst, idx) => {
                              runningPaid += Number(inst.amount || 0);
                              const bal = Math.max(0, Number((Number(selectedLayby.total_amount || 0) - runningPaid).toFixed(2)));
                              return (
                                <div key={inst.id} className="flex justify-between items-center text-[9.5px] py-1.5">
                                  <div>
                                    <p className="font-bold text-slate-700">#{idx + 1} • {inst.payment_method}</p>
                                    <p className="text-[8px] text-slate-400">{new Date(inst.created_at).toLocaleString()} • {inst.received_by}</p>
                                  </div>
                                  <div className="text-right font-mono">
                                    <p className="font-bold text-emerald-700">+{settings.currency}{Number(inst.amount || 0).toFixed(2)}</p>
                                    <p className="text-[8px] text-slate-500">Bal: {settings.currency}{bal.toFixed(2)}</p>
                                  </div>
                                </div>
                              );
                            })
                          )}
                        </div>
                      </div>

                      {settings.termsAndConditions && (
                        <div className="border-t border-dashed border-slate-200 pt-1.5 text-[8px] text-slate-500">
                          <span className="font-bold uppercase block">Terms & Conditions</span>
                          <p className="whitespace-pre-line font-mono">{settings.termsAndConditions}</p>
                        </div>
                      )}
                    </div>
                  );
                })()}

                {/* WhatsApp Statement Share */}
                <div className="bg-indigo-50 border border-indigo-150 rounded-xl p-2.5 flex flex-col gap-1.5 print:hidden">
                  <div className="flex items-center gap-1.5 select-none text-[9px] text-indigo-800 font-extrabold uppercase">
                    <span>📱 Send Statement PDF via WhatsApp</span>
                  </div>
                  <div className="flex gap-2">
                    <input
                      type="tel"
                      value={statementWhatsappPhone}
                      onChange={(e) => { setStatementWhatsappPhone(e.target.value); setStatementWhatsappError(null); }}
                      placeholder="e.g. +260977XXXXXX"
                      className="flex-1 bg-white border border-slate-200 rounded-lg px-2 py-1 text-xs text-slate-800 font-semibold focus:outline-indigo-500 font-mono"
                    />
                    <button
                      type="button"
                      disabled={statementWhatsappSending}
                      onClick={() => handleStatementWhatsAppSend(statementWhatsappPhone)}
                      className="px-2.5 py-1 bg-indigo-600 hover:bg-indigo-700 disabled:opacity-50 text-white rounded-lg text-[10px] font-black cursor-pointer transition-colors uppercase inline-flex items-center gap-1"
                    >
                      <Send size={10} />
                      {statementWhatsappSending ? 'Preparing...' : 'Send PDF'}
                    </button>
                  </div>
                  {statementWhatsappError && (
                    <p className="text-[10px] font-bold text-rose-600 bg-rose-50 border border-rose-200 rounded-lg px-2 py-1">
                      {statementWhatsappError}
                    </p>
                  )}
                  {statementWhatsappResult && statementWhatsappResult.success && (
                    <div className="bg-white border border-emerald-200 rounded-lg p-2 flex flex-col gap-1.5 text-[10px]">
                      <span className="font-bold text-emerald-800">
                        {statementWhatsappResult.mode === 'cloud_api'
                          ? `✓ Statement (${statementWhatsappResult.filename}) sent to +${statementWhatsappResult.phone}.`
                          : `✓ Statement (${statementWhatsappResult.filename}) ready for +${statementWhatsappResult.phone}.`}
                      </span>
                      <div className="flex flex-wrap gap-1.5">
                        {statementWhatsappResult.whatsappUrl && (
                          <a
                            href={statementWhatsappResult.whatsappUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="px-2 py-1 bg-emerald-600 hover:bg-emerald-700 text-white rounded font-black uppercase inline-flex items-center gap-1"
                          >
                            <Send size={9} /> Open WhatsApp
                          </a>
                        )}
                        {statementWhatsappResult.canShareFile && lastCompiledStatementPdf && (
                          <button
                            type="button"
                            onClick={() => sharePdfFileDirectly(lastCompiledStatementPdf.filename, lastCompiledStatementPdf.doc, lastCompiledStatementPdf.caption)}
                            className="px-2 py-1 bg-indigo-600 hover:bg-indigo-700 text-white rounded font-black uppercase cursor-pointer inline-flex items-center gap-1"
                          >
                            <Share2 size={9} /> Share PDF
                          </button>
                        )}
                        {statementWhatsappResult.pdfUrl && (
                          <a
                            href={statementWhatsappResult.pdfUrl}
                            target="_blank"
                            rel="noopener noreferrer"
                            className="px-2 py-1 bg-slate-100 hover:bg-slate-200 text-slate-700 rounded font-bold inline-flex items-center gap-1"
                          >
                            <Download size={9} /> View PDF
                          </a>
                        )}
                      </div>
                    </div>
                  )}
                </div>

                {/* Action buttons */}
                <div className="grid grid-cols-3 gap-2 print:hidden">
                  <button
                    type="button"
                    onClick={() => generateLaybyStatementPdf(selectedLayby, installments, false)}
                    className="flex items-center justify-center gap-1 py-1.5 px-2 border border-slate-250 hover:bg-slate-50 text-slate-700 rounded-lg text-[10px] font-black cursor-pointer transition-all uppercase"
                  >
                    <Download size={11} className="text-slate-500" />
                    Download PDF
                  </button>
                  <button
                    type="button"
                    onClick={() => safeSystemPrint()}
                    className="flex items-center justify-center gap-1 py-1.5 px-2 bg-indigo-600 hover:bg-indigo-700 text-white rounded-lg text-[10px] font-black cursor-pointer transition-all uppercase"
                  >
                    <Printer size={11} />
                    Print
                  </button>
                  <button
                    type="button"
                    onClick={() => setShowStatementModal(false)}
                    className="py-1.5 px-2 bg-slate-900 hover:bg-slate-850 text-white rounded-lg text-[10px] font-black tracking-wider text-center cursor-pointer transition-all uppercase"
                  >
                    Close
                  </button>
                </div>
              </div>
            </motion.div>
          </div>
        )}
      </AnimatePresence>

    </div>
  );
}
