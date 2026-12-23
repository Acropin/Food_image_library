import { RestaurantPhotos } from './RestaurantPhotos';
/// <reference types="vite/client" />

/**
 * @license
 * SPDX-License-Identifier: Apache-2.0
 */

import React, { useState, useEffect, useRef, useCallback } from 'react';
import chefHatLogo from './assets/chef-hat-logo.png';
import {
  Upload,
  Link as LinkIcon,
  Sparkles,
  CheckCircle2,
  AlertCircle,
  Copy,
  CreditCard,
  RefreshCw,
  Search,
  Layers,
  ArrowLeft,
  ArrowRight,
  Store,
  Github,
  User,
  Table as TableIcon,
  Clock,
  Eye,
  X,
  Trophy,
} from 'lucide-react';
import type { ImageAsset, MlInspectionResult } from './lib/images/types';
import type { InventoryTableRow } from './lib/server/dataset-target-store';
import { dishLookup } from './lib/client/priority-check';
import { distinctGallery } from './lib/images/inventory-match';
import { distinctPhotos, batchForm, batchPhotos, resolveBatch, type BatchPhoto } from './lib/client/batch-dishes';
import { dishNameError } from './lib/images/submission-name';
import { photoError, submitPhoto, uploadRights, PhotoSignInRequired, type ContributionLicense } from './lib/client/photo-upload';
import { apiFetch } from './lib/client/api';
import { inventoryData, type DatasetResponse } from './lib/client/inventory';
import { useUtcDay } from './lib/client/use-utc-day';
import { DishPrompt } from './components/DishPrompt';
import { LibraryImage } from './components/LibraryImage';
import { InventoryExcelTable } from './components/InventoryExcelTable';
import { ReviewQueueView } from './components/ReviewQueueView';
import { MetadataInspectorModal } from './components/MetadataInspectorModal';
import { VariantPreviewModal } from './components/VariantPreviewModal';
import { ContributorAccessPanel } from './components/ContributorAccessPanel';
import { ContributorLeaderboard } from './components/ContributorLeaderboard';

interface ProcessResponse {
  asset: ImageAsset;
  warning?: string;
  sourceDimensions?: { width: number; height: number };
  mlInspection?: MlInspectionResult;
}

type AccessState = 'checking' | 'required' | 'unconfigured' | 'authenticated' | 'pending' | 'blocked' | 'unavailable';
type UserRoleView = 'landing' | 'viewer' | 'contributor' | 'restaurant_owner';

function readContributorGitHub(): string {
  try {
    const saved = window.localStorage.getItem('acropin_contributor_github') || '';
    return saved === 'acropin-contributor' ? '' : saved;
  } catch {
    return '';
  }
}

function saveContributorGitHub(value: string): void {
  try {
    if (value) window.localStorage.setItem('acropin_contributor_github', value);
    else window.localStorage.removeItem('acropin_contributor_github');
    window.localStorage.removeItem('acropin_contributor_email');
  } catch {
    // Browser storage can be unavailable in private or embedded browsing contexts.
  }
}

interface SignedInContributor {
  id: string;
  login: string;
  provider: 'github' | 'google';
  name?: string;
  avatarUrl: string;
  profileUrl: string;
  accessStatus: 'active' | 'pending' | 'blocked';
  contributionCount: number;
  todayCount?: number;
  contributionDay?: string;
  lastSubmissionAt?: string;
}

interface AuthStatusResponse {
  required: boolean;
  authenticated: boolean;
  administrator?: boolean;
  githubConfigured?: boolean;
  githubSignInUrl?: string | null;
  googleSignInUrl?: string | null;
  dailyContributionLimit?: number;
  contributor?: SignedInContributor | null;
}

interface CustomerSubscriptionView {
  id: string;
  owner_id: string;
  razorpay_subscription_id: string;
  status: string;
  current_start: number | null;
  current_end: number | null;
  cancel_at_cycle_end: number;
  paid_count: number;
  total_count: number;
}

interface CustomerPaymentView {
  razorpay_payment_id: string;
  amount_paise: number;
  amount_refunded_paise: number;
  refund_status: 'partial' | 'full' | null;
  currency: string;
  status: string;
  paid_at: number | null;
  created_at: string;
}

interface CustomerBillingInfo {
  razorpayConfigured: boolean;
  pricing: {
    firstMonthInr: number;
    recurringInr: number;
    apiRequestsPerCycle: number;
    customImageUploadsPerCycle: number;
    quotaSource: 'subscription' | 'provisional-default' | 'admin-configured';
  };
  subscription: CustomerSubscriptionView | null;
  subscriptionActive: boolean;
  usage: {
    apiRequestsUsed: number;
    imageDeliveriesUsed: number;
    customImagesUploaded: number;
    monthlyApiLimit: number;
    monthlyCustomImageLimit: number;
    periodEnd: number;
  } | null;
  apiKey: { id: string; prefix: string | null; label: string; createdAt: string } | null;
  domains: Array<{ id: string; hostname: string; verification_token: string; verified_at: string | null; created_at: string }>;
  payments: CustomerPaymentView[];
}

interface AdminSubscriptionView {
  id: string;
  owner_id: string;
  razorpay_subscription_id: string;
  razorpay_mode: 'test' | 'live';
  status: string;
  amount_paise: number;
  upfront_amount_paise: number;
  current_start: number | null;
  current_end: number | null;
  charge_at: number | null;
  paid_count: number;
  total_count: number;
  cancel_at_cycle_end: number;
  monthly_requests_limit: number;
  monthly_image_upload_limit: number;
  last_payment_id: string | null;
  created_at: string;
  api_key_prefix: string | null;
  verified_domain_count: number;
  api_requests_used: number | null;
  image_deliveries_used: number | null;
  custom_images_uploaded: number | null;
  payment_count: number;
  customer: {
    id: string;
    name: string;
    login: string | null;
    email: string | null;
    provider: string;
  };
}

export default function App() {
  const [accessState, setAccessState] = useState<AccessState>('checking');
  const [isAdmin, setIsAdmin] = useState(false);
  const [githubConfigured, setGithubConfigured] = useState(false);
  const [githubSignInUrl, setGithubSignInUrl] = useState('/api/auth/github');
  const [googleSignInUrl, setGoogleSignInUrl] = useState<string | null>(null);
  const today = useUtcDay();
  const [contributorDailyLimit, setContributorDailyLimit] = useState(3);
  const [currentContributor, setCurrentContributor] = useState<SignedInContributor | null>(null);
  const [showSignInModal, setShowSignInModal] = useState(false);
  const [signInModalMessage, setSignInModalMessage] = useState<string | null>(null);
  const [authNotice, setAuthNotice] = useState<string | null>(null);
  const [signingOut, setSigningOut] = useState(false);
  const [signOutError, setSignOutError] = useState<string | null>(null);
  const [roleView, setRoleView] = useState<UserRoleView>('landing');
  const hasAutoRoutedRef = useRef(false);
  const [activeTab, setActiveTab] = useState<'inventory' | 'processor' | 'queue' | 'assets' | 'contributors' | 'leaderboard' | 'restaurant_plan' | 'admin_subscriptions'>('inventory');
  const [inputMode, setInputMode] = useState<'upload' | 'bulk' | 'url'>('upload');
  const [selectionError, setSelectionError] = useState<string | null>(null);
  const [bulkWarning, setBulkWarning] = useState<string | null>(null);
  const [bulkFiles, setBulkFiles] = useState<BatchPhoto[]>([]);
  const [bulkProgress, setBulkProgress] = useState<string | null>(null);

  // File & URL state
  const [file, setFile] = useState<File | null>(null);
  const [filePreview, setFilePreview] = useState<string | null>(null);
  const [imageUrl, setImageUrl] = useState<string>('');

  // Dish identity comes from the imported menu inventory or a custom dish name.
  const [selectedTargetId, setSelectedTargetId] = useState('');
  const [customDishName, setCustomDishName] = useState('');

  // Contributor and rights metadata
  const [contributorGitHub, setContributorGitHub] = useState<string>(readContributorGitHub);
  const [licenseType, setLicenseType] = useState<ContributionLicense>('');
  const [requiredAttribution, setRequiredAttribution] = useState('');
  const [rightsAttested, setRightsAttested] = useState(false);
  const [allowPublicUse, setAllowPublicUse] = useState(false);
  const [submitDirect, setSubmitDirect] = useState<boolean>(false);

  // Processing state
  const [isProcessing, setIsProcessing] = useState<boolean>(false);
  const [lastResult, setLastResult] = useState<ProcessResponse | null>(null);
  const [errorMessage, setErrorMessage] = useState<string | null>(null);

  // Inventory Table state
  const [datasetData, setDatasetData] = useState<DatasetResponse | null>(null);
  const [isLoadingDataset, setIsLoadingDataset] = useState<boolean>(false);
  const lastDatasetFocusRefresh = useRef(0);
  const selectedTarget = (datasetData?.rows ?? []).find((row) => row.id === selectedTargetId);
  const dishTitle = selectedTarget?.name ?? customDishName.trim();
  const universalSlug = selectedTarget?.universalSlug ?? (dishTitle ? dishTitle.toLowerCase().replace(/[^a-z0-9]+/g, '_').replace(/^_|_$/g, '') : '');
  const { customer: customerUpload, privatePhoto: isPrivateCustomerUpload, license: effectiveContributionLicense } =
    uploadRights(isAdmin, currentContributor?.provider, allowPublicUse, licenseType);

  useEffect(() => {
    setLastResult(null);
    setAllowPublicUse(false);
    setRightsAttested(false);
    setLicenseType('');
    setSubmitDirect(false);
  }, [currentContributor?.id, isAdmin]);

  // Acropin SaaS subscription, API key and verified domain state
  const [billingInfo, setBillingInfo] = useState<CustomerBillingInfo | null>(null);
  const [checkoutBusy, setCheckoutBusy] = useState<'monthly' | null>(null);
  const [checkoutNotice, setCheckoutNotice] = useState<{ type: 'success' | 'error'; text: string } | null>(null);
  const [issuedApiKey, setIssuedApiKey] = useState<string | null>(null);
  const [domainInput, setDomainInput] = useState('');
  const [domainBusy, setDomainBusy] = useState(false);
  const [domainNotice, setDomainNotice] = useState<string | null>(null);
  const [adminSubscriptions, setAdminSubscriptions] = useState<AdminSubscriptionView[]>([]);
  const [adminSubscriptionsMode, setAdminSubscriptionsMode] = useState<'test' | 'live'>('test');
  const [adminSubscriptionsLoading, setAdminSubscriptionsLoading] = useState(false);
  const [adminSubscriptionsError, setAdminSubscriptionsError] = useState<string | null>(null);
  const [adminQuotaSettings, setAdminQuotaSettings] = useState({
    monthlyRequestsLimit: 5_000,
    monthlyImageUploadLimit: 10,
    source: 'provisional-default' as 'provisional-default' | 'admin-configured',
    updatedAt: null as string | null,
  });
  const [adminQuotaDraft, setAdminQuotaDraft] = useState({ monthlyRequestsLimit: 5_000, monthlyImageUploadLimit: 10 });
  const [adminQuotaSaving, setAdminQuotaSaving] = useState(false);
  const [adminQuotaMessage, setAdminQuotaMessage] = useState<string | null>(null);

  // Review Queue state
  const [pendingAssets, setPendingAssets] = useState<ImageAsset[]>([]);
  const [isLoadingQueue, setIsLoadingQueue] = useState<boolean>(false);

  // Catalog Assets
  const [visitorCatalog, setCatalog] = useState<ImageAsset[]>([]);
  // Signed-in users already receive the matching photos with inventory.
  const catalog = React.useMemo(() => {
    if (accessState !== 'authenticated') return visitorCatalog;
    const unique = new Map<string, ImageAsset>();
    for (const { status, asset } of datasetData?.rows ?? []) {
      if (status === 'available' && asset && asset.visibility !== 'private') unique.set(asset.id, asset);
    }
    return distinctGallery([...unique.values()].sort((a, b) => (b.createdAt || '').localeCompare(a.createdAt || '')));
  }, [accessState, datasetData, visitorCatalog]);
  const [assetSearch, setAssetSearch] = useState<string>('');

  // Modals state
  const [inspectingAsset, setInspectingAsset] = useState<ImageAsset | null>(null);
  const [viewingVariantsAsset, setViewingVariantsAsset] = useState<ImageAsset | null>(null);

  // Drag and drop
  const [isDragOver, setIsDragOver] = useState(false);

  const authRevision = useRef(0);
  const activeIdentity = useRef<string | null>(null);
  const refreshAuthStatus = useCallback(async (): Promise<AuthStatusResponse> => {
    const revision = ++authRevision.current;
    let status: AuthStatusResponse;
    try {
      const response = await apiFetch('/api/auth/status', { cache: 'no-store' });
      if (!response.ok) throw new Error('Could not check dashboard access.');
      status = await response.json() as AuthStatusResponse;
      status.administrator = status.authenticated === true && status.administrator === true &&
        status.contributor?.accessStatus === 'active';
    } catch (error) {
      if (revision === authRevision.current) {
        setIsAdmin(false);
        setCurrentContributor(null);
        setAccessState('unavailable');
      }
      throw error;
    }
    if (revision !== authRevision.current) throw new Error('Session changed.');
    // An OAuth cookie is shared between tabs. Discard the entire old account's
    // in-memory state, including pending responses, before displaying another.
    const identity = status.contributor?.accessStatus === 'active'
      ? JSON.stringify([status.contributor.id, status.administrator]) : null;
    if (activeIdentity.current && activeIdentity.current !== identity) {
      setIsAdmin(false);
      setCurrentContributor(null);
      setAccessState('checking');
      setActiveTab('assets');
      window.location.reload();
      throw new Error('Account changed.');
    }
    activeIdentity.current = identity;
    setGithubConfigured(Boolean(status.githubConfigured));
    setGithubSignInUrl(status.githubSignInUrl || '/api/auth/github');
    setGoogleSignInUrl(status.googleSignInUrl || null);
    setContributorDailyLimit(status.dailyContributionLimit || 3);
    setCurrentContributor(status.contributor || null);
    if (status.administrator) {
      setIsAdmin(true);
      setAccessState('authenticated');
      if (!hasAutoRoutedRef.current) {
        hasAutoRoutedRef.current = true;
        setRoleView('restaurant_owner');
      }
    } else if (status.contributor?.accessStatus === 'active') {
      setIsAdmin(false);
      setAccessState('authenticated');
      if (!hasAutoRoutedRef.current) {
        hasAutoRoutedRef.current = true;
        if (status.contributor.provider === 'google') {
          setRoleView('restaurant_owner');
          setActiveTab('processor');
        } else {
          setRoleView('contributor');
        }
      }
    } else if (status.contributor?.accessStatus === 'pending') {
      setIsAdmin(false);
      setAccessState('pending');
      if (!hasAutoRoutedRef.current) {
        hasAutoRoutedRef.current = true;
        setRoleView('contributor');
        setActiveTab('assets');
      }
    } else if (status.contributor?.accessStatus === 'blocked') {
      setIsAdmin(false);
      setAccessState('blocked');
      if (!hasAutoRoutedRef.current) {
        hasAutoRoutedRef.current = true;
        setRoleView('viewer');
        setActiveTab('assets');
      }
    } else if (status.required && !status.githubConfigured && !status.googleSignInUrl) {
      setIsAdmin(false);
      setAccessState('unconfigured');
      setActiveTab((tab) => tab === 'inventory' ? 'assets' : tab);
    } else {
      setIsAdmin(false);
      
      setAccessState('required');
      setActiveTab((tab) => tab === 'inventory' ? 'assets' : tab);
    }
    return status;
  }, []);

  useEffect(() => {
    const refresh = () => { void refreshAuthStatus().catch(() => {}); };
    const restore = (event: PageTransitionEvent) => { if (event.persisted) refresh(); };
    refresh();
    window.addEventListener('focus', refresh);
    window.addEventListener('pageshow', restore);
    return () => {
      ++authRevision.current;
      window.removeEventListener('focus', refresh);
      window.removeEventListener('pageshow', restore);
    };
  }, [refreshAuthStatus]);

  useEffect(() => {
    const handleOAuthMessage = (data: unknown) => {
      if (!data || typeof data !== 'object') return;
      const message = data as { type?: unknown; result?: unknown; message?: unknown };
      if (message.type !== 'acropin-github-oauth' && message.type !== 'acropin-google-oauth') return;
      if (message.result === 'sign-in-failed') {
        void refreshAuthStatus().catch(() => {});
        setSignInModalMessage(typeof message.message === 'string'
          ? message.message
          : 'Sign-in could not be completed. Try again.');
        return;
      }

      void refreshAuthStatus().then((status) => {
        setShowSignInModal(false);
        setSignInModalMessage(null);
        if (status.contributor?.accessStatus === 'active' || status.administrator) {
          const account = status.contributor;
          const role = status.administrator
            ? 'library owner'
            : account?.provider === 'google'
              ? 'restaurant owner'
              : 'contributor';
          const name = account?.provider === 'github' ? `@${account.login}` : account?.name;
          setAuthNotice(`Signed in as ${role}${name ? ` · ${name}` : ''}.`);
        } else if (status.contributor?.accessStatus === 'blocked') {
          setAuthNotice('This account is blocked from submitting images. Contact the library owner for help.');
        }
      }).catch(() => setSignInModalMessage('Sign-in finished, but access could not be refreshed. Reload this page and try again.'));
    };
    const handleWindowMessage = (event: MessageEvent<unknown>) => {
      if (event.origin !== window.location.origin) return;
      handleOAuthMessage(event.data);
    };
    window.addEventListener('message', handleWindowMessage);
    const returned = new URL(window.location.href);
    for (const provider of ['google', 'github']) {
      const result = returned.searchParams.get(provider);
      if (result !== 'signed-in' && result !== 'sign-in-failed') continue;
      returned.searchParams.delete(provider);
      window.history.replaceState(null, '', returned);
      if (result === 'sign-in-failed') setShowSignInModal(true);
      handleOAuthMessage({ type: `acropin-${provider}-oauth`, result });
    }
    const authChannel = 'BroadcastChannel' in window ? new BroadcastChannel('acropin-auth') : null;
    authChannel?.addEventListener('message', (event: MessageEvent<unknown>) => handleOAuthMessage(event.data));
    return () => {
      window.removeEventListener('message', handleWindowMessage);
      authChannel?.close();
    };
  }, [refreshAuthStatus]);

  useEffect(() => {
    return () => {
      if (filePreview) URL.revokeObjectURL(filePreview);
    };
  }, [filePreview]);

  // Save contributor settings to localStorage
  useEffect(() => {
    saveContributorGitHub(contributorGitHub);
  }, [contributorGitHub]);

  const inventoryRequest = useRef<AbortController | null>(null);
  const fetchDataset = useCallback(async () => {
    inventoryRequest.current?.abort();
    const request = new AbortController();
    inventoryRequest.current = request;
    setIsLoadingDataset(true);
    try {
      const res = await apiFetch('/api/dataset/targets', { cache: 'no-store', signal: request.signal });
      if (!res.ok) throw new Error('HTTP ' + res.status);
      const data = await res.json();
      if (request.signal.aborted) return;
      setDatasetData(inventoryData(data));
      lastDatasetFocusRefresh.current = Date.now();
    } catch (err) {
      if (!request.signal.aborted) console.error('Failed to load dataset targets:', err);
    } finally {
      if (inventoryRequest.current === request) {
        inventoryRequest.current = null;
        setIsLoadingDataset(false);
      }
    }
  }, []);

  useEffect(() => {
    if (accessState !== 'authenticated') return;
    void fetchDataset();
    return () => {
      inventoryRequest.current?.abort();
      inventoryRequest.current = null;
      lastDatasetFocusRefresh.current = 0;
      setDatasetData(null);
      setSelectedTargetId('');
    };
  }, [accessState, currentContributor?.id, fetchDataset]);

  // Inventory and gallery share a single refresh when the user returns.
  // Focus + visibility can fire together, so throttle them into one request.
  useEffect(() => {
    if (accessState !== 'authenticated' || (activeTab !== 'inventory' && activeTab !== 'assets')) return;

    const refreshWhenVisible = () => {
      // Returning from the priority file picker must not trigger a separate catalog request.
      if (document.visibilityState !== 'visible' || document.getElementById('priority-import')) return;
      const now = Date.now();
      if (inventoryRequest.current || now - lastDatasetFocusRefresh.current < 2_000) return;
      void fetchDataset();
    };
    refreshWhenVisible();
    window.addEventListener('focus', refreshWhenVisible);
    document.addEventListener('visibilitychange', refreshWhenVisible);

    return () => {
      window.removeEventListener('focus', refreshWhenVisible);
      document.removeEventListener('visibilitychange', refreshWhenVisible);
    };
  }, [accessState, activeTab, fetchDataset]);

  // Load Review Queue
  const fetchReviewQueue = useCallback(async () => {
    setIsLoadingQueue(true);
    try {
      const res = await apiFetch('/api/images/review-queue');
      if (res.ok) {
        const data = await res.json();
        setPendingAssets(data.pending || []);
      }
    } catch (err) {
      console.error('Failed to load review queue:', err);
    } finally {
      setIsLoadingQueue(false);
    }
  }, []);

  // Load Approved Catalog
  const fetchCatalog = useCallback(async () => {
    try {
      const res = await apiFetch('/api/images/catalog?status=approved&view=gallery');
      if (res.ok) {
        const data = await res.json();
        setCatalog(data.assets || []);
      }
    } catch (err) {
      console.error('Failed to load catalog:', err);
    }
  }, []);

  useEffect(() => {
    if (accessState === 'checking' || accessState === 'unavailable') return;
    if (accessState === 'authenticated') {
      if (isAdmin) fetchReviewQueue();
      else setPendingAssets([]);
    } else {
      void fetchCatalog();
      setDatasetData(null);
      setPendingAssets([]);
    }
  }, [accessState, isAdmin, fetchReviewQueue, fetchCatalog]);

  // A CSV/menu row is the single source of dish name and slug.
  const handleSelectForContribution = (row: InventoryTableRow) => {
    setInputMode('upload');
    setSelectedTargetId(row.id);
    setCustomDishName('');
    setLastResult(null);
    setErrorMessage(null);
    setActiveTab('processor');
  };

  const selectImageFile = (selected: File) => {
    setLastResult(null);
    const error = photoError(selected);
    setErrorMessage(null);
    setSelectionError(error ?? null);
    if (error) {
      setFile(null);
      setFilePreview(null);
      return;
    }
    setErrorMessage(null);
    setFile(selected);
    setFilePreview(URL.createObjectURL(selected));
    setInputMode('upload');
    if (accessState === 'required' || accessState === 'unconfigured') {
      setSignInModalMessage('Sign in before submitting. Select your photo again after sign-in.');
      setShowSignInModal(true);
    }
  };

  // Drag and drop handling
  const handleDrop = (e: React.DragEvent) => {
    e.preventDefault();
    setIsDragOver(false);
    if (isProcessing) return;
    if (e.dataTransfer.files && e.dataTransfer.files[0]) {
      selectImageFile(e.dataTransfer.files[0]);
    }
  };

  const handleFileSelect = (e: React.ChangeEvent<HTMLInputElement>) => {
    if (e.target.files && e.target.files[0]) {
      selectImageFile(e.target.files[0]);
      e.target.value = "";
    }
  };

  // Use the confirmed server timestamp, including for partially successful batches.
  function recordSubmission(asset: ImageAsset) {
    if (isAdmin || !asset.createdAt) return;
    const day = asset.createdAt.slice(0, 10);
    setCurrentContributor(previous => {
      if (!previous || previous.id !== currentContributor?.id) return previous;
      return {
        ...previous,
        contributionCount: previous.contributionCount + 1,
        todayCount: previous.contributionDay === day ? (previous.todayCount ?? 0) + 1 : 1,
        contributionDay: day,
        lastSubmissionAt: asset.createdAt,
      };
    });
  }

  // Process & Submit Image
  const handleProcessAndSubmit = async (e: React.FormEvent) => {
    e.preventDefault();
    if (accessState !== 'authenticated') {
      if (accessState === 'required' || accessState === 'unconfigured') {
        setSignInModalMessage('Sign in before submitting. Select your photo again after sign-in.');
        setShowSignInModal(true);
      } else if (accessState === 'blocked') {
        setErrorMessage('This account cannot submit images. Contact the library owner for help.');
      } else {
        setErrorMessage('The sign-in service is unavailable. Try again in a moment.');
      }
      return;
    }
    if (!datasetData && !isPrivateCustomerUpload) {
      setErrorMessage('Load inventory before submitting a photo. Refresh inventory and try again.');
      return;
    }
    if (inputMode !== 'bulk' && selectedTargetId && selectedTarget?.status !== 'missing') {
      setErrorMessage('This dish is no longer missing a photo. Choose another dish from inventory.');
      return;
    }
    if (inputMode !== 'bulk' && !selectedTarget && dishTitle) {
      const existing = dishLookup(datasetData?.rows ?? [])(dishTitle);
      if (existing === null) {
        setErrorMessage('Multiple inventory dishes match. Choose the exact dish from the food list.');
        return;
      }
      if (existing) {
        setErrorMessage(existing.status === 'missing'
          ? 'This dish is already in inventory. Select it from the food list.'
          : 'This dish already has a photo or is in review.');
        return;
      }
    }
    if (inputMode === 'upload' && !file) {
      setErrorMessage('Please drop or select an image file.');
      return;
    }
    if (inputMode === 'url' && !imageUrl.trim()) {
      setErrorMessage('Please enter an image URL.');
      return;
    }
    const nameError = dishNameError(dishTitle);
    if (inputMode !== 'bulk' && nameError) {
      setErrorMessage(nameError);
      return;
    }
    if (!effectiveContributionLicense || !rightsAttested) {
      setErrorMessage('Confirm that you have the rights needed for this image and its selected use.');
      return;
    }
    if (effectiveContributionLicense === 'CC-BY-4.0' && !requiredAttribution.trim()) {
      setErrorMessage('Attribution text is required for CC-BY-4.0 images.');
      return;
    }

    setIsProcessing(true);
    setErrorMessage(null);
    setLastResult(null);

    try {
      if (inputMode === 'bulk') {
        if (!bulkFiles.length) throw new Error('Select photos first.');
        setBulkProgress(null);
        const batch = resolveBatch(bulkFiles, datasetData?.rows ?? []);
        const failed: BatchPhoto[] = [];
        const errors: string[] = [];
        let saved = 0;
        for (const [index, photo] of batch.entries()) {
          const item = photo.file;
          setBulkProgress('Uploading ' + (index + 1) + ' of ' + bulkFiles.length);
          try {
            const invalid = photoError(item);
            if (invalid) throw new Error(invalid);
            const fd = batchForm(photo);
            fd.append('licenseType', effectiveContributionLicense);
            fd.append('rightsAttested', 'true');
            fd.append('requiredAttribution', requiredAttribution);
            fd.append('allowPublicUse', String(!isPrivateCustomerUpload));
            const uploaded = await submitPhoto('/api/images/upload', { method: 'POST', body: fd });
            recordSubmission(uploaded.asset);
            saved++;
          } catch (error) {
            if (error instanceof PhotoSignInRequired) {
              setBulkFiles([...failed, ...bulkFiles.slice(index)]);
              setBulkProgress(saved + ' submitted before sign-in expired.');
              throw error;
            }
            failed.push(photo);
            errors.push(photo.name + ' — ' + (error instanceof Error ? error.message : 'Upload failed'));
          }
        }
        setBulkFiles(failed);
        setBulkProgress(saved + ' submitted for review, ' + failed.length + ' remaining.');
        if (errors.length) setErrorMessage(errors.slice(0, 3).join(' · '));
        if (saved) {
          // Bulk submissions always enter review. The approved list is unchanged.
          if (!failed.length) setRightsAttested(false);
          setSelectedTargetId('');
          setCustomDishName('');
          void fetchDataset();
          if (isAdmin) void fetchReviewQueue();
        }
        return;
      }
      let data;
      if (inputMode === 'upload' && file) {
        const formData = new FormData();
        formData.append('image', file);
        formData.append('dishName', dishTitle);
        if (!selectedTarget) formData.append('proposeDish', 'true');
        formData.append('universalName', universalSlug);
        formData.append('contributorGitHub', contributorGitHub);
        if (isAdmin && submitDirect) formData.append('submitDirect', 'true');
        formData.append('licenseType', effectiveContributionLicense);
        formData.append('requiredAttribution', requiredAttribution);
        formData.append('rightsAttested', String(rightsAttested));
        formData.append('allowPublicUse', String(!isPrivateCustomerUpload));

        data = await submitPhoto('/api/images/upload', {
          method: 'POST',
          body: formData,
        });
      } else {
        data = await submitPhoto('/api/images/process-url', {
          method: 'POST',
          headers: { 'Content-Type': 'application/json' },
          body: JSON.stringify({
            imageUrl,
            dishName: dishTitle,
            proposeDish: !selectedTarget,
            universalName: universalSlug,
            contributorGitHub,
            submitDirect: isAdmin && submitDirect,
            licenseType: effectiveContributionLicense,
            requiredAttribution,
            rightsAttested,
            allowPublicUse: !isPrivateCustomerUpload,
          }),
        });
      }

      recordSubmission(data.asset);
      setLastResult(data);
      setRightsAttested(false);
      setSelectedTargetId('');
      setCustomDishName('');
      if (inputMode === 'upload') {
        setFile(null);
        setFilePreview(null);
      } else setImageUrl('');
      // Refresh inventory and queue
      void fetchDataset();
      if (isAdmin && data.asset.approvalStatus !== 'approved') void fetchReviewQueue();
    } catch (err: unknown) {
      if (err instanceof PhotoSignInRequired) {
        setAccessState('required');
        setSignInModalMessage(err.message);
        setShowSignInModal(true);
      }
      setErrorMessage(err instanceof Error ? err.message : String(err));
    } finally {
      setIsProcessing(false);
    }
  };

  // Handle Review Decision
  const handleReviewDecision = async (id: string, decision: 'approve' | 'reject', reason?: string) => {
    const res = await apiFetch(`/api/images/review-queue/${encodeURIComponent(id)}/decision`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ decision, rejectionReason: reason }),
    });
    const payload = await res.json().catch(() => null) as { error?: string; asset?: ImageAsset } | null;
    if (!res.ok) {
      throw new Error(payload?.error || `Review action failed (HTTP ${res.status}). Refresh the queue and try again.`);
    }
    setPendingAssets((current) => current.filter((asset) => asset.id !== id));
    // Refresh dataset summaries without delaying the review action.
    void fetchDataset();
  };

  // Delete Target Dish
  const handleDeleteTarget = async (id: string) => {
    if (!confirm('Are you sure you want to remove this dish target from the inventory?')) return;
    try {
      const res = await apiFetch(`/api/dataset/targets/${id}`, { method: 'DELETE' });
      if (res.ok) {
        fetchDataset();
      }
    } catch (err) {
      console.error('Failed to delete target:', err);
    }
  };

  // Import CSV or Excel Data
  const handleImportCsvOrExcel = async (rawText: string, queueAction?: 'prepend' | 'clear') => {
    const res = await apiFetch('/api/dataset/targets/import', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ rawText, queueAction }),
    });
    if (!res.ok) {
      const body = await res.json().catch(() => ({})) as { error?: string };
      throw new Error(body.error || `Import failed with status ${res.status}.`);
    }
    const body = await res.json() as { datasetStatus?: DatasetResponse; duplicates?: number; addedCount?: number };
    if (body.datasetStatus) setDatasetData(inventoryData(body.datasetStatus));
    else await fetchDataset();
    return { added: body.addedCount ?? 0, duplicates: body.duplicates ?? 0 };
  };

  // Add Target Dish
  const handleAddTargetDish = async (name: string, category: string, dietary: string) => {
    const res = await apiFetch('/api/dataset/targets/add', {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({ name, category, dietary }),
    });
    if (res.ok) {
      fetchDataset();
    }
  };

  const handleSignOut = async () => {
    setSigningOut(true);
    setSignOutError(null);
    try {
      const response = await apiFetch('/api/auth/logout', { method: 'POST', cache: 'no-store' });
      if (!response.ok) throw new Error('Sign-out failed.');
      ++authRevision.current;
      activeIdentity.current = null;
      setCurrentContributor(null);
      setIsAdmin(false);
      setBillingInfo(null);
      setIssuedApiKey(null);
      setAdminSubscriptions([]);
      setAdminSubscriptionsError(null);
      setCheckoutNotice(null);
      setAuthNotice(null);
      setDatasetData(null);
      setPendingAssets([]);
      setCatalog([]);
      setAccessState('required');
      hasAutoRoutedRef.current = false;
      setRoleView('landing');
      setActiveTab('assets');
    } catch {
      setSignOutError('Could not sign out. Try again.');
    } finally {
      setSigningOut(false);
    }
  };

  const beginSignIn = (_provider: 'github' | 'google', url: string) => {
    setSignInModalMessage(null);
    window.location.assign(url);
  };

  const fetchBilling = useCallback(async () => {
    if (accessState !== 'authenticated') return;
    try {
      const res = await apiFetch('/api/restaurant/billing', { cache: 'no-store' });
      if (res.ok) setBillingInfo(await res.json() as CustomerBillingInfo);
    } catch {
      // Ignore transient billing fetch errors; the next dashboard visit retries.
    }
  }, [accessState]);

  useEffect(() => {
    if (activeTab === 'restaurant_plan' && accessState === 'authenticated') {
      void fetchBilling();
    }
  }, [activeTab, accessState, fetchBilling]);

  const fetchAdminSubscriptions = useCallback(async () => {
    if (!isAdmin) return;
    setAdminSubscriptionsLoading(true);
    setAdminSubscriptionsError(null);
    try {
      const [response, quotaResponse] = await Promise.all([
        apiFetch('/api/admin/subscriptions', { cache: 'no-store' }),
        apiFetch('/api/admin/subscription-limits', { cache: 'no-store' }),
      ]);
      const result = await response.json().catch(() => ({})) as {
        mode?: 'test' | 'live';
        subscriptions?: AdminSubscriptionView[];
        error?: string;
      };
      if (!response.ok) throw new Error(result.error || 'Could not load subscription records.');
      setAdminSubscriptions(result.subscriptions || []);
      setAdminSubscriptionsMode(result.mode || 'test');

      const quotaResult = await quotaResponse.json().catch(() => ({})) as {
        monthlyRequestsLimit?: number;
        monthlyImageUploadLimit?: number;
        source?: 'provisional-default' | 'admin-configured';
        updatedAt?: string | null;
        error?: string;
      };
      if (!quotaResponse.ok) throw new Error(quotaResult.error || 'Could not load subscription quota settings.');
      const quotaSettings = {
        monthlyRequestsLimit: quotaResult.monthlyRequestsLimit ?? 5_000,
        monthlyImageUploadLimit: quotaResult.monthlyImageUploadLimit ?? 10,
        source: quotaResult.source ?? 'provisional-default',
        updatedAt: quotaResult.updatedAt ?? null,
      };
      setAdminQuotaSettings(quotaSettings);
      setAdminQuotaDraft({
        monthlyRequestsLimit: quotaSettings.monthlyRequestsLimit,
        monthlyImageUploadLimit: quotaSettings.monthlyImageUploadLimit,
      });
    } catch (error) {
      setAdminSubscriptionsError(error instanceof Error ? error.message : 'Could not load subscription records.');
    } finally {
      setAdminSubscriptionsLoading(false);
    }
  }, [isAdmin]);

  const handleSaveAdminQuotaSettings = async () => {
    setAdminQuotaSaving(true);
    setAdminQuotaMessage(null);
    try {
      const response = await apiFetch('/api/admin/subscription-limits', {
        method: 'PUT',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify(adminQuotaDraft),
      });
      const result = await response.json().catch(() => ({})) as {
        monthlyRequestsLimit?: number;
        monthlyImageUploadLimit?: number;
        source?: 'provisional-default' | 'admin-configured';
        updatedAt?: string | null;
        error?: string;
      };
      if (!response.ok) throw new Error(result.error || 'Could not save quota settings.');
      const nextSettings = {
        monthlyRequestsLimit: result.monthlyRequestsLimit ?? adminQuotaDraft.monthlyRequestsLimit,
        monthlyImageUploadLimit: result.monthlyImageUploadLimit ?? adminQuotaDraft.monthlyImageUploadLimit,
        source: result.source ?? 'admin-configured',
        updatedAt: result.updatedAt ?? null,
      };
      setAdminQuotaSettings(nextSettings);
      setAdminQuotaDraft({
        monthlyRequestsLimit: nextSettings.monthlyRequestsLimit,
        monthlyImageUploadLimit: nextSettings.monthlyImageUploadLimit,
      });
      setAdminQuotaMessage('Default quotas saved. They apply to new subscriptions; existing subscriptions are unchanged.');
    } catch (error) {
      setAdminQuotaMessage(error instanceof Error ? error.message : 'Could not save quota settings.');
    } finally {
      setAdminQuotaSaving(false);
    }
  };

  useEffect(() => {
    if (activeTab === 'admin_subscriptions' && isAdmin) void fetchAdminSubscriptions();
  }, [activeTab, isAdmin, fetchAdminSubscriptions]);

  const loadRazorpayScript = (): Promise<boolean> => {
    if (typeof window !== 'undefined' && (window as unknown as { Razorpay?: unknown }).Razorpay) {
      return Promise.resolve(true);
    }
    return new Promise((resolve) => {
      const script = document.createElement('script');
      script.src = 'https://checkout.razorpay.com/v1/checkout.js';
      script.async = true;
      script.onload = () => resolve(true);
      script.onerror = () => resolve(false);
      document.body.appendChild(script);
    });
  };

  const handleSelectPlan = async () => {
    setCheckoutNotice(null);
    if (accessState !== 'authenticated') {
      setSignInModalMessage('Sign in with Google to start your Acropin subscription.');
      setShowSignInModal(true);
      return;
    }

    setCheckoutBusy('monthly');
    try {
      const createRes = await apiFetch('/api/restaurant/subscription/create', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ plan: 'monthly' }),
      });
      const createData = await createRes.json().catch(() => ({})) as {
        subscriptionId?: string;
        keyId?: string;
        firstMonthInr?: number;
        recurringInr?: number;
        error?: string;
        code?: string;
      };
      if (!createRes.ok || !createData.subscriptionId || !createData.keyId) {
        if (createData.code === 'RAZORPAY_NOT_CONFIGURED') {
          throw new Error('Razorpay API credentials are not configured on the Acropin Worker.');
        }
        throw new Error(createData.error || 'Could not create your Razorpay subscription.');
      }

      const loaded = await loadRazorpayScript();
      if (!loaded) throw new Error('Could not load Razorpay Checkout. Check your connection and try again.');

      const RazorpayCtor = (window as unknown as {
        Razorpay: new (options: Record<string, unknown>) => { open: () => void };
      }).Razorpay;
      const checkout = new RazorpayCtor({
        key: createData.keyId,
        subscription_id: createData.subscriptionId,
        name: 'Acropin Food Image Library',
        description: '₹199 for the first month, then ₹99/month',
        prefill: {
          name: currentContributor?.name || currentContributor?.login || '',
        },
        theme: { color: '#d97706' },
        handler: async (response: {
          razorpay_payment_id: string;
          razorpay_subscription_id: string;
          razorpay_signature: string;
        }) => {
          try {
            const verifyRes = await apiFetch('/api/restaurant/subscription/verify', {
              method: 'POST',
              headers: { 'Content-Type': 'application/json' },
              body: JSON.stringify(response),
            });
            const verifyData = await verifyRes.json().catch(() => ({})) as {
              verified?: boolean;
              status?: string;
              accessActive?: boolean;
              message?: string;
              error?: string;
            };
            if (!verifyRes.ok || !verifyData.verified) {
              throw new Error(verifyData.error || 'Razorpay subscription verification failed.');
            }
            await fetchBilling();
            setCheckoutNotice({
              type: 'success',
              text: verifyData.accessActive
                ? 'Your subscription is active. Generate your API key below.'
                : 'Payment authorization verified. Razorpay is activating your subscription; refresh the billing status shortly.',
            });
          } catch (error) {
            setCheckoutNotice({
              type: 'error',
              text: error instanceof Error ? error.message : 'Subscription verification failed.',
            });
          }
        },
        modal: {
          ondismiss: () => {
            setCheckoutNotice((current) => current || {
              type: 'error',
              text: 'Checkout was closed before authorization completed. You can resume from this page.',
            });
            void fetchBilling();
          },
        },
      });
      checkout.open();
    } catch (error) {
      setCheckoutNotice({
        type: 'error',
        text: error instanceof Error ? error.message : 'Unable to start subscription checkout.',
      });
    } finally {
      setCheckoutBusy(null);
    }
  };

  const handleGenerateApiKey = async (rotate = false) => {
    setCheckoutNotice(null);
    try {
      const response = await apiFetch('/api/restaurant/api-key', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ rotate }),
      });
      const result = await response.json().catch(() => ({})) as {
        apiKey?: string;
        keyPrefix?: string;
        message?: string;
        error?: string;
      };
      if (!response.ok || !result.apiKey) {
        throw new Error(result.error || result.message || 'Could not generate the API key.');
      }
      setIssuedApiKey(result.apiKey);
      setCheckoutNotice({
        type: 'success',
        text: 'API key generated. Copy it now; the full key is shown only once.',
      });
      await fetchBilling();
    } catch (error) {
      setCheckoutNotice({
        type: 'error',
        text: error instanceof Error ? error.message : 'Could not generate your API key.',
      });
    }
  };

  const handleCancelSubscription = async (restart = false) => {
    const prompt = restart
      ? 'Cancel this failed or unused subscription now? No new payment is taken. You can then start a fresh authorization.'
      : 'Cancel automatic renewal? Your access will remain active until the current paid billing period ends.';
    if (!confirm(prompt)) return;
    try {
      const response = await apiFetch('/api/restaurant/subscription/cancel', { method: 'POST' });
      const result = await response.json().catch(() => ({})) as {
        error?: string;
        success?: boolean;
        cancelAtCycleEnd?: boolean;
        cancelledImmediately?: boolean;
      };
      if (!response.ok) throw new Error(result.error || 'Could not cancel the subscription.');
      setCheckoutNotice({
        type: 'success',
        text: result.cancelledImmediately
          ? 'The previous subscription was cancelled. You can now start a fresh subscription authorization.'
          : 'Automatic renewal has been scheduled to stop at the end of this billing period. Your access remains active until then.',
      });
      await fetchBilling();
    } catch (error) {
      setCheckoutNotice({ type: 'error', text: error instanceof Error ? error.message : 'Subscription cancellation failed.' });
    }
  };

  const handleResumeSubscription = async () => {
    setCheckoutNotice(null);
    try {
      const response = await apiFetch('/api/restaurant/subscription/resume', { method: 'POST' });
      const result = await response.json().catch(() => ({})) as { error?: string; status?: string };
      if (!response.ok) throw new Error(result.error || 'Could not resume the subscription.');
      setCheckoutNotice({ type: 'success', text: 'Your subscription resume request was accepted by Razorpay.' });
      await fetchBilling();
    } catch (error) {
      setCheckoutNotice({ type: 'error', text: error instanceof Error ? error.message : 'Subscription resume failed.' });
    }
  };

  const handleAddDomain = async () => {
    const domain = domainInput.trim();
    if (!domain) return;
    setDomainBusy(true);
    setDomainNotice(null);
    try {
      const response = await apiFetch('/api/restaurant/domains', {
        method: 'POST',
        headers: { 'Content-Type': 'application/json' },
        body: JSON.stringify({ domain }),
      });
      const result = await response.json().catch(() => ({})) as {
        domain?: { id: string; hostname: string; verification_token: string; verified_at: string | null };
        dnsRecord?: { type: string; name: string; value: string };
        error?: string;
      };
      if (!response.ok || !result.domain || !result.dnsRecord) throw new Error(result.error || 'Could not register this domain.');
      setDomainInput('');
      setDomainNotice(`Add a DNS TXT record: ${result.dnsRecord.name} = ${result.dnsRecord.value}`);
      await fetchBilling();
    } catch (error) {
      setDomainNotice(error instanceof Error ? error.message : 'Domain registration failed.');
    } finally {
      setDomainBusy(false);
    }
  };

  const handleVerifyDomain = async (id: string) => {
    setDomainBusy(true);
    setDomainNotice(null);
    try {
      const response = await apiFetch(`/api/restaurant/domains/${encodeURIComponent(id)}/verify`, { method: 'POST' });
      const result = await response.json().catch(() => ({})) as { verified?: boolean; hostname?: string; error?: string };
      if (!response.ok || !result.verified) throw new Error(result.error || 'Domain verification failed.');
      setDomainNotice(`${result.hostname} is verified and can now receive signed image URLs.`);
      await fetchBilling();
    } catch (error) {
      setDomainNotice(error instanceof Error ? error.message : 'Domain verification failed.');
    } finally {
      setDomainBusy(false);
    }
  };

  const handleDeleteDomain = async (id: string) => {
    if (!confirm('Remove this verified domain? Existing image links from it will stop working.')) return;
    try {
      const response = await apiFetch(`/api/restaurant/domains/${encodeURIComponent(id)}`, { method: 'DELETE' });
      const result = await response.json().catch(() => ({})) as { error?: string };
      if (!response.ok) throw new Error(result.error || 'Could not remove the domain.');
      await fetchBilling();
    } catch (error) {
      setDomainNotice(error instanceof Error ? error.message : 'Could not remove the domain.');
    }
  };

  if (accessState === 'checking' || accessState === 'unavailable') {
    return (
      <main className="min-h-screen bg-slate-950 text-slate-100 flex items-center justify-center p-4">
        <section className="w-full max-w-md rounded-2xl border border-slate-800 bg-slate-900 p-7 shadow-2xl">
          <div className="mb-5 flex items-center gap-3">
            <img src={chefHatLogo} alt="Acropin" className="h-11 w-11 object-contain" />
            <div>
              <h1 className="font-bold text-lg">Acropin Food Library</h1>
              <p className="text-xs text-slate-400">Contributor and owner sign-in</p>
            </div>
          </div>
          {accessState === 'checking' ? (
            <p className="text-sm text-slate-300">Checking dashboard access…</p>
          ) : (
            <div className="space-y-3 text-sm text-rose-200">
              <p>The dashboard API is unavailable.</p>
              <button onClick={() => window.location.reload()} className="rounded-lg bg-slate-800 px-3 py-2 text-xs text-slate-100">Try again</button>
            </div>
          )}
        </section>
      </main>
    );
  }

  if (roleView === 'landing') {
    return (
      <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col justify-between px-4 py-10 sm:py-16">
        <div className="max-w-5xl w-full mx-auto space-y-10">
          <header className="text-center space-y-3">
            <div className="inline-flex items-center justify-center gap-3">
              <img src={chefHatLogo} alt="Acropin" className="h-12 w-12 object-contain" />
              <span className="text-2xl sm:text-3xl font-bold tracking-tight text-white">Acropin Food Library</span>
            </div>
            <p className="text-sm sm:text-base text-slate-400 max-w-xl mx-auto">
              Choose how you want to use Acropin today.
            </p>
            {authNotice && (
              <div className="max-w-xl mx-auto rounded-lg border border-emerald-500/40 bg-emerald-500/10 px-4 py-2.5 text-xs text-emerald-200">
                {authNotice}
              </div>
            )}
          </header>

          <main className="grid grid-cols-1 md:grid-cols-3 gap-6">
            {/* 1. Visitor / Viewer */}
            <section className="rounded-2xl border border-slate-800 bg-slate-900/90 p-6 flex flex-col justify-between shadow-lg hover:border-emerald-500/50 transition-colors">
              <div className="space-y-4">
                <div className="w-11 h-11 rounded-xl bg-emerald-500/10 border border-emerald-500/20 flex items-center justify-center text-emerald-400">
                  <Eye className="w-5 h-5" />
                </div>
                <div className="space-y-1.5">
                  <h2 className="text-lg font-semibold text-white">Visitor</h2>
                  <p className="text-sm text-slate-400">Browse the top-rated food image library and contributor rewards.</p>
                </div>
              </div>
              <div className="pt-6">
                <button
                  type="button"
                  onClick={() => { setRoleView('viewer'); setActiveTab('assets'); }}
                  className="w-full min-h-12 px-4 py-2.5 rounded-xl bg-emerald-600 hover:bg-emerald-500 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors"
                >
                  Browse Library <ArrowRight className="w-4 h-4" />
                </button>
                <p className="mt-2 text-[11px] text-slate-500 text-center">No sign-in required</p>
              </div>
            </section>

            {/* 2. Contributor (GitHub ONLY) */}
            <section className="rounded-2xl border border-slate-800 bg-slate-900/90 p-6 flex flex-col justify-between shadow-lg hover:border-sky-500/50 transition-colors">
              <div className="space-y-4">
                <div className="w-11 h-11 rounded-xl bg-sky-500/10 border border-sky-500/20 flex items-center justify-center text-sky-400">
                  <Upload className="w-5 h-5" />
                </div>
                <div className="space-y-1.5">
                  <h2 className="text-lg font-semibold text-white">Contributor</h2>
                  <p className="text-sm text-slate-400">Sign in with GitHub to request access. Once approved, you can submit dish photos for review.</p>
                </div>
              </div>
              <div className="pt-6">
                <button
                  type="button"
                  onClick={() => {
                    if (isAdmin || currentContributor?.provider === 'github') {
                      setRoleView('contributor');
                      setActiveTab(accessState === 'authenticated' ? 'processor' : 'assets');
                    } else if (githubConfigured) {
                      beginSignIn('github', githubSignInUrl);
                    }
                  }}
                  disabled={(!isAdmin && currentContributor?.provider === 'google') || (!isAdmin && currentContributor?.provider !== 'github' && !githubConfigured)}
                  className="w-full min-h-12 px-4 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 disabled:opacity-50 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors"
                >
                  <Github className="w-4 h-4" />
                  {currentContributor?.provider === 'github'
                    ? `Open Studio (@${currentContributor.login})`
                    : currentContributor?.provider === 'google'
                      ? 'Sign out of Google to use GitHub'
                      : 'Sign in with GitHub'}
                </button>
                <p className="mt-2 text-[11px] text-slate-500 text-center">GitHub account only</p>
              </div>
            </section>

            {/* 3. Restaurant Owner (Google ONLY) */}
            <section className="rounded-2xl border border-slate-800 bg-slate-900/90 p-6 flex flex-col justify-between shadow-lg hover:border-amber-500/50 transition-colors">
              <div className="space-y-4">
                <div className="w-11 h-11 rounded-xl bg-amber-500/10 border border-amber-500/20 flex items-center justify-center text-amber-400">
                  <Store className="w-5 h-5" />
                </div>
                <div className="space-y-1.5">
                  <h2 className="text-lg font-semibold text-white">Restaurant Owner</h2>
                  <p className="text-sm text-slate-400">Upload restaurant dish photos, manage menus, and use the Web API.</p>
                </div>
              </div>
              <div className="pt-6">
                <button
                  type="button"
                  onClick={() => {
                    if (isAdmin || currentContributor?.provider === 'google') {
                      setRoleView('restaurant_owner');
                      setActiveTab('restaurant_plan');
                    } else if (googleSignInUrl) {
                      beginSignIn('google', googleSignInUrl);
                    }
                  }}
                  disabled={(!isAdmin && currentContributor?.provider === 'github') || (!isAdmin && currentContributor?.provider !== 'google' && !googleSignInUrl)}
                  className="w-full min-h-12 px-4 py-2.5 rounded-xl bg-amber-600 hover:bg-amber-500 disabled:opacity-50 text-white text-sm font-semibold flex items-center justify-center gap-2 transition-colors"
                >
                  <span className="inline-flex h-4 w-4 items-center justify-center rounded-full bg-white text-slate-900 text-[10px] font-bold">G</span>
                  {isAdmin || currentContributor?.provider === 'google'
                    ? 'Open Restaurant Dashboard'
                    : currentContributor?.provider === 'github'
                      ? 'Sign out of GitHub to use Google'
                      : 'Sign in with Google'}
                </button>
                <p className="mt-2 text-[11px] text-slate-500 text-center">Google account only</p>
              </div>
            </section>
          </main>
        </div>

      </div>
    );
  }

  return (
    <div className="min-h-screen bg-slate-950 text-slate-100 flex flex-col font-sans antialiased">
      {/* Top Header */}
      <header className="border-b border-slate-800 bg-slate-900/90 backdrop-blur-md sticky top-0 z-40">
        <div className="max-w-7xl mx-auto w-full px-3 sm:px-6 lg:px-8 min-h-16 py-2 sm:py-0 flex flex-col sm:flex-row sm:items-center gap-2 sm:justify-between">
          <div className="flex min-w-0 items-center gap-2.5 sm:gap-3">
            <button
              type="button"
              onClick={() => setRoleView('landing')}
              className="inline-flex items-center gap-1.5 rounded-lg border border-slate-700 bg-slate-800/80 px-2.5 py-1.5 text-xs font-medium text-slate-200 hover:bg-slate-700 hover:text-white transition-colors shrink-0"
              title="Back to all roles"
            >
              <ArrowLeft className="h-3.5 w-3.5" />
              Back
            </button>
            <img src={chefHatLogo} alt="Acropin" className="h-9 w-9 shrink-0 object-contain" />
            <div className="min-w-0">
              <div className="flex items-center gap-2">
                <h1 className="font-bold text-base text-slate-100 tracking-tight">Acropin</h1>
                <span className="hidden sm:inline px-2 py-0.5 rounded-full bg-emerald-500/10 border border-emerald-500/30 text-emerald-400 text-[10px] font-mono font-semibold">
                  {isAdmin
                    ? 'Library Owner'
                    : roleView === 'restaurant_owner'
                      ? 'Restaurant Owner'
                      : roleView === 'contributor'
                        ? (accessState === 'authenticated' ? 'Contributor' : 'GitHub Member')
                        : 'Visitor'}
                </span>
              </div>
              <p className="hidden md:block truncate text-xs text-slate-400">
                {roleView === 'restaurant_owner'
                  ? 'Restaurant menu, dish photos & Web API'
                  : roleView === 'contributor'
                    ? 'Contributor photo studio & dish inventory'
                    : 'Browse top-rated approved food images'}
              </p>
            </div>
          </div>

          {/* Navigation Tabs */}
          <nav aria-label="Main navigation" className="flex max-w-full sm:w-auto overflow-x-auto items-center gap-1 bg-slate-950 p-1 rounded-xl border border-slate-800 text-xs font-medium">
            {roleView === 'restaurant_owner' && (
              <button
                type="button"
                aria-label="Restaurant Plan and API"
                title="Restaurant Plan & API"
                onClick={() => setActiveTab('restaurant_plan')}
                className={`min-h-10 shrink-0 px-3 sm:px-3.5 py-1.5 rounded-lg flex items-center gap-1.5 transition-colors ${
                  activeTab === 'restaurant_plan'
                    ? 'bg-amber-600 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
                }`}
              >
                <Store className="w-3.5 h-3.5" />
                <span className="hidden lg:inline">Plans &amp; Web API</span>
              </button>
            )}
            {accessState === 'authenticated' && roleView === 'contributor' && (
              <button
                type="button"
                aria-label="Inventory"
                title="Inventory"
                onClick={() => {
                  if (accessState === 'authenticated') setActiveTab('inventory');
                  else {
                    setSignInModalMessage('Sign in with GitHub to open contributor inventory.');
                    setShowSignInModal(true);
                  }
                }}
                className={`min-h-10 shrink-0 px-3 sm:px-3.5 py-1.5 rounded-lg flex items-center gap-1.5 transition-colors ${
                  activeTab === 'inventory'
                    ? 'bg-emerald-600 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
                }`}
              >
                <TableIcon className="w-3.5 h-3.5" />
                <span className="hidden lg:inline">Inventory</span>
              </button>
            )}

            {accessState === 'authenticated' && (roleView === 'contributor' || roleView === 'restaurant_owner') && (
              <button
                type="button"
                aria-label={roleView === 'restaurant_owner' ? 'Upload dish photos' : 'Process and contribute'}
                title={roleView === 'restaurant_owner' ? 'Upload dish photos' : 'Process and contribute'}
                onClick={() => setActiveTab('processor')}
                className={`min-h-10 shrink-0 px-3 sm:px-3.5 py-1.5 rounded-lg flex items-center gap-1.5 transition-colors ${
                  activeTab === 'processor'
                    ? 'bg-sky-600 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
                }`}
              >
                <Upload className="w-3.5 h-3.5" />
                <span className="hidden lg:inline">{roleView === 'restaurant_owner' ? 'Upload Dish Photos' : 'Contribute'}</span>
              </button>
            )}

            {isAdmin && <button
              type="button"
              aria-label="Review queue"
              title="Review queue"
              onClick={() => setActiveTab('queue')}
              className={`min-h-10 shrink-0 px-3 sm:px-3.5 py-1.5 rounded-lg flex items-center gap-1.5 transition-colors ${
                activeTab === 'queue'
                  ? 'bg-indigo-600 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
              }`}
            >
              <Clock className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">Review Queue</span>
              {pendingAssets.length > 0 && (
                <span className="ml-0.5 px-1.5 py-0.2 rounded-full bg-amber-500 text-slate-950 text-[10px] font-bold">
                  {pendingAssets.length}
                </span>
              )}
            </button>}

            <button
              type="button"
              aria-label="Catalog assets"
              title="Catalog assets"
              onClick={() => setActiveTab('assets')}
              className={`min-h-10 shrink-0 px-3 sm:px-3.5 py-1.5 rounded-lg flex items-center gap-1.5 transition-colors ${
                activeTab === 'assets'
                  ? 'bg-slate-800 text-white shadow-sm'
                  : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
              }`}
            >
              <Layers className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">{roleView === 'restaurant_owner' ? `Image Library (${catalog.length})` : `Assets (${catalog.length})`}</span>
            </button>
            {roleView !== 'restaurant_owner' && (
              <button
                type="button"
                aria-label="Contributor rewards"
                title="Contributor rewards"
                onClick={() => setActiveTab('leaderboard')}
                className={`min-h-10 shrink-0 px-3 sm:px-3.5 py-1.5 rounded-lg flex items-center gap-1.5 transition-colors ${
                  activeTab === 'leaderboard'
                    ? 'bg-emerald-700 text-white shadow-sm'
                    : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
                }`}
              >
                <Trophy className="w-3.5 h-3.5" />
                <span className="hidden lg:inline">Rewards</span>
              </button>
            )}
            {isAdmin && <button
              type="button"
              aria-label="Customer subscriptions"
              title="Customer subscriptions"
              onClick={() => setActiveTab('admin_subscriptions')}
              className={`min-h-10 shrink-0 px-3 sm:px-3.5 py-1.5 rounded-lg flex items-center gap-1.5 transition-colors ${
                activeTab === 'admin_subscriptions' ? 'bg-amber-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
              }`}
            >
              <CreditCard className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">Subscriptions</span>
            </button>}
            {isAdmin && <button
              type="button"
              aria-label="Contributor access"
              title="Contributor access"
              onClick={() => setActiveTab('contributors')}
              className={`min-h-10 shrink-0 px-3 sm:px-3.5 py-1.5 rounded-lg flex items-center gap-1.5 transition-colors ${
                activeTab === 'contributors' ? 'bg-violet-600 text-white shadow-sm' : 'text-slate-400 hover:text-slate-200 hover:bg-slate-900'
              }`}
            >
              <User className="w-3.5 h-3.5" />
              <span className="hidden lg:inline">Contributors</span>
            </button>}
          </nav>
          {(isAdmin || currentContributor) && (
            <button
              onClick={() => void handleSignOut()}
              disabled={signingOut}
              className="self-end sm:self-auto sm:ml-2 min-h-10 rounded-lg border border-slate-700 px-3 py-1.5 text-xs text-slate-300 hover:bg-slate-800"
            >
              {signingOut ? 'Signing out…' : isAdmin ? 'Sign out (Owner)' : `Sign out (${currentContributor?.provider === 'github' ? `@${currentContributor.login}` : currentContributor?.name || 'Google'})`}
            </button>
          )}
          {roleView === 'contributor' && !isAdmin && !currentContributor && githubConfigured && (
            <button
              onClick={() => beginSignIn('github', githubSignInUrl)}
              className="self-end sm:self-auto sm:ml-2 min-h-10 rounded-lg bg-sky-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-sky-500 flex items-center gap-1.5"
            >
              <Github className="w-3.5 h-3.5" />
              Sign in with GitHub
            </button>
          )}
          {roleView === 'restaurant_owner' && !isAdmin && !currentContributor && googleSignInUrl && (
            <button
              onClick={() => beginSignIn('google', googleSignInUrl)}
              className="self-end sm:self-auto sm:ml-2 min-h-10 rounded-lg bg-amber-600 px-3 py-1.5 text-xs font-semibold text-white hover:bg-amber-500"
            >
              Sign in with Google
            </button>
          )}
        </div>
      </header>

      {/* Main Content Body */}
      <main className="flex-1 max-w-7xl w-full mx-auto px-3 sm:px-6 lg:px-8 py-4 sm:py-6 lg:py-8">
        {signOutError && <p role="alert" className="mb-4 text-sm text-rose-300">{signOutError}</p>}
        {authNotice && (
          <div role="status" className="mb-4 flex items-start justify-between gap-3 rounded-lg border border-emerald-800 bg-emerald-950/40 px-4 py-3 text-sm text-emerald-200">
            <span>{authNotice}</span>
            <button aria-label="Dismiss message" onClick={() => setAuthNotice(null)} className="shrink-0 text-emerald-200/80 hover:text-white"><X className="h-4 w-4" /></button>
          </div>
        )}
        {accessState === 'pending' && (
          <div role="status" className="mb-4 rounded-lg border border-amber-800 bg-amber-950/40 px-4 py-3 text-sm text-amber-200">
            Your request is waiting for the library owner’s approval. You can browse public photos while you wait.
            <button className="ml-3 underline" onClick={() => void refreshAuthStatus().catch(() => {})}>Check access</button>
          </div>
        )}
        {accessState === 'blocked' && (
          <div role="status" className="mb-4 rounded-lg border border-rose-800 bg-rose-950/40 px-4 py-3 text-sm text-rose-200">
            This account cannot submit images. Contact the library owner if you think this is an error.
          </div>
        )}
        {/* TAB: ACROPIN SUBSCRIPTION, API ACCESS & VERIFIED DOMAINS */}
        {activeTab === 'restaurant_plan' && (
          <div className="space-y-6">
            <section className="rounded-2xl border border-amber-500/30 bg-gradient-to-br from-slate-900 via-slate-900 to-amber-950/20 p-6 sm:p-7">
              <div className="flex flex-col lg:flex-row lg:items-center lg:justify-between gap-6">
                <div className="max-w-2xl space-y-3">
                  <span className="inline-flex items-center gap-1.5 rounded-full border border-amber-500/30 bg-amber-500/10 px-2.5 py-1 text-xs font-semibold text-amber-300">
                    <Sparkles className="h-3.5 w-3.5" /> Acropin Food Image Library · Monthly subscription
                  </span>
                  <h2 className="text-2xl font-bold text-white">Your restaurant image API</h2>
                  <p className="text-sm leading-relaxed text-slate-300">
                    This Web API subscription covers catalog delivery. Restaurant photo processing uses your linked restaurant plan and costs ₹1 per successful photo.
                  </p>
                </div>
                <div className="min-w-56 rounded-2xl border border-amber-500/30 bg-slate-950/80 p-5">
                  <p className="text-xs font-semibold uppercase tracking-wide text-amber-300">First month</p>
                  <div className="mt-1 flex items-baseline gap-2">
                    <span className="text-4xl font-extrabold text-white">₹199</span>
                    <span className="text-xs text-slate-400">today</span>
                  </div>
                  <div className="my-3 h-px bg-slate-800" />
                  <p className="text-xs text-slate-400">Then just</p>
                  <div className="flex items-baseline gap-1">
                    <span className="text-2xl font-bold text-emerald-300">₹99</span>
                    <span className="text-xs text-slate-400">/ month</span>
                  </div>
                  <p className="mt-2 text-[11px] leading-relaxed text-slate-500">Automatic monthly renewal. Cancel renewal at any time; access continues through the paid period.</p>
                </div>
              </div>
              <div className="mt-5 flex flex-wrap items-center gap-2 text-[11px] text-slate-400">
                {billingInfo && (
                  <>
                    <span className="rounded-full bg-slate-800 px-3 py-1.5">{billingInfo.pricing.apiRequestsPerCycle.toLocaleString()} API requests / cycle</span>
                  </>
                )}
                <span className="rounded-full bg-slate-800 px-3 py-1.5">Team image review</span>
                <span className="rounded-full bg-slate-800 px-3 py-1.5">Private customer images</span>
                <span className="rounded-full bg-slate-800 px-3 py-1.5">Verified-domain delivery</span>
              </div>
              {billingInfo?.pricing.quotaSource === 'provisional-default' && (
                <p className="mt-3 text-[11px] leading-relaxed text-amber-200/80">
                  Usage allowances currently use provisional defaults. Acropin has not finalized these quota amounts as a permanent plan commitment.
                </p>
              )}
            </section>

            {checkoutNotice && (
              <div role="status" className={checkoutNotice.type === 'success'
                ? 'rounded-xl border border-emerald-500/40 bg-emerald-950/30 px-4 py-3 text-sm text-emerald-200'
                : 'rounded-xl border border-rose-500/40 bg-rose-950/30 px-4 py-3 text-sm text-rose-200'}>
                {checkoutNotice.text}
              </div>
            )}

            <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 sm:p-6 space-y-4">
              <div className="flex flex-wrap items-center justify-between gap-3">
                <div>
                  <h3 className="text-base font-semibold text-white">Subscription status</h3>
                  <p className="mt-1 text-xs text-slate-400">Razorpay recurring billing and current access state.</p>
                </div>
                {billingInfo?.subscription && (
                  <span className={billingInfo.subscriptionActive
                    ? 'rounded-full bg-emerald-500/15 px-3 py-1 text-xs font-semibold text-emerald-300'
                    : 'rounded-full bg-amber-500/15 px-3 py-1 text-xs font-semibold text-amber-300'}>
                    {billingInfo.subscription.status.toUpperCase()}
                  </span>
                )}
              </div>

              {billingInfo?.subscriptionActive && billingInfo.subscription ? (
                <div className="grid grid-cols-1 sm:grid-cols-3 gap-3">
                  <div className="rounded-xl bg-slate-950 p-4">
                    <p className="text-[11px] text-slate-500">Current subscription</p>
                    <p className="mt-1 text-sm font-semibold text-emerald-300">Active</p>
                  </div>
                  <div className="rounded-xl bg-slate-950 p-4">
                    <p className="text-[11px] text-slate-500">Current period ends</p>
                    <p className="mt-1 text-sm font-semibold text-white">
                      {billingInfo.subscription.current_end
                        ? new Date(billingInfo.subscription.current_end * 1000).toLocaleDateString()
                        : 'Awaiting Razorpay cycle date'}
                    </p>
                  </div>
                  <div className="rounded-xl bg-slate-950 p-4">
                    <p className="text-[11px] text-slate-500">Renewal</p>
                    <p className="mt-1 text-sm font-semibold text-white">
                      {billingInfo.subscription.cancel_at_cycle_end ? 'Scheduled to cancel' : 'Automatic'}
                    </p>
                  </div>
                </div>
              ) : (
                <div className="rounded-xl border border-slate-700 bg-slate-950/80 p-4">
                  <p className="text-sm font-semibold text-white">
                    {billingInfo?.subscription ? 'Subscription authorization is not active yet.' : 'Activate your Acropin subscription'}
                  </p>
                  <p className="mt-1 text-xs leading-relaxed text-slate-400">
                    Complete Razorpay authorization. API access and API-key creation become available only after Acropin receives and verifies the subscription activation event.
                  </p>
                  {billingInfo?.subscription?.status === 'paused' ? (
                    <div className="mt-4 flex flex-wrap gap-2">
                      <button
                        type="button"
                        disabled={!billingInfo?.razorpayConfigured}
                        onClick={() => void handleResumeSubscription()}
                        className="inline-flex min-h-11 items-center justify-center rounded-xl bg-emerald-600 px-5 py-2.5 text-sm font-bold text-white hover:bg-emerald-500 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        Resume subscription
                      </button>
                      <button
                        type="button"
                        onClick={() => void handleCancelSubscription(true)}
                        className="inline-flex min-h-11 items-center justify-center rounded-xl border border-slate-700 px-4 py-2.5 text-xs font-semibold text-slate-300 hover:bg-slate-800"
                      >
                        Cancel paused subscription
                      </button>
                    </div>
                  ) : ['pending', 'halted', 'created'].includes(billingInfo?.subscription?.status || '') ? (
                    <div className="mt-4 flex flex-wrap gap-2">
                      <button
                        type="button"
                        onClick={() => void handleCancelSubscription(true)}
                        className="inline-flex min-h-11 items-center justify-center rounded-xl border border-rose-800 px-4 py-2.5 text-xs font-semibold text-rose-300 hover:bg-rose-950/40"
                      >
                        Cancel this setup and retry
                      </button>
                      <button
                        type="button"
                        disabled={checkoutBusy !== null || !billingInfo?.razorpayConfigured}
                        onClick={() => void handleSelectPlan()}
                        className="inline-flex min-h-11 items-center justify-center rounded-xl bg-amber-500 px-5 py-2.5 text-sm font-bold text-slate-950 hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
                      >
                        {checkoutBusy ? 'Opening secure checkout…' : 'Subscribe · ₹199 first month'}
                      </button>
                    </div>
                  ) : (
                    <button
                      type="button"
                      disabled={checkoutBusy !== null || !billingInfo?.razorpayConfigured}
                      onClick={() => void handleSelectPlan()}
                      className="mt-4 inline-flex min-h-11 items-center justify-center rounded-xl bg-amber-500 px-5 py-2.5 text-sm font-bold text-slate-950 hover:bg-amber-400 disabled:cursor-not-allowed disabled:opacity-50"
                    >
                      {checkoutBusy ? 'Opening secure checkout…' : 'Subscribe · ₹199 first month'}
                    </button>
                  )}
                  {!billingInfo?.razorpayConfigured && (
                    <p className="mt-2 text-[11px] text-rose-300">Razorpay is not configured on the production Worker yet.</p>
                  )}
                </div>
              )}

              {billingInfo?.subscriptionActive && (
                <div className="flex flex-wrap gap-2">
                  {!billingInfo.apiKey ? (
                    <button type="button" onClick={() => void handleGenerateApiKey(false)}
                      className="inline-flex min-h-10 items-center justify-center rounded-lg bg-emerald-600 px-4 py-2 text-xs font-semibold text-white hover:bg-emerald-500">
                      Generate API key
                    </button>
                  ) : (
                    <button type="button" onClick={() => void handleGenerateApiKey(true)}
                      className="inline-flex min-h-10 items-center justify-center rounded-lg bg-slate-800 px-4 py-2 text-xs font-semibold text-slate-100 hover:bg-slate-700">
                      Rotate API key
                    </button>
                  )}
                  {!billingInfo.subscription?.cancel_at_cycle_end && (
                    <button type="button" onClick={() => void handleCancelSubscription()}
                      className="inline-flex min-h-10 items-center justify-center rounded-lg border border-rose-900 px-4 py-2 text-xs font-semibold text-rose-300 hover:bg-rose-950/40">
                      Cancel automatic renewal
                    </button>
                  )}
                </div>
              )}
            </section>

            {billingInfo?.subscriptionActive && (
              <>
                <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 sm:p-6 space-y-4">
                  <div>
                    <h3 className="text-base font-semibold text-white">Monthly usage</h3>
                    <p className="mt-1 text-xs text-slate-400">Usage resets with the Razorpay subscription billing cycle.</p>
                  </div>
                  <div className="grid grid-cols-1 sm:grid-cols-3 gap-4">
                    <div className="rounded-xl bg-slate-950 p-4">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-xs text-slate-400">API requests</span>
                        <span className="text-sm font-semibold text-white tabular-nums">
                          {(billingInfo.usage?.apiRequestsUsed ?? 0).toLocaleString()} / {(billingInfo.usage?.monthlyApiLimit ?? billingInfo.pricing.apiRequestsPerCycle).toLocaleString()}
                        </span>
                      </div>
                      <div className="mt-3 h-2 overflow-hidden rounded-full bg-slate-800">
                        <div className="h-full rounded-full bg-amber-400" style={{ width: Math.min(100, ((billingInfo.usage?.apiRequestsUsed ?? 0) / Math.max(1, billingInfo.usage?.monthlyApiLimit ?? billingInfo.pricing.apiRequestsPerCycle)) * 100) + '%' }} />
                      </div>
                    </div>
                    <div className="rounded-xl bg-slate-950 p-4">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-xs text-slate-400">Image deliveries</span>
                        <span className="text-sm font-semibold text-white tabular-nums">
                          {(billingInfo.usage?.imageDeliveriesUsed ?? 0).toLocaleString()}
                        </span>
                      </div>
                      <p className="mt-3 text-[11px] leading-relaxed text-slate-500">Successful signed image loads, included in API request usage.</p>
                    </div>
                    <div className="rounded-xl bg-slate-950 p-4">
                      <div className="flex items-center justify-between gap-3">
                        <span className="text-xs text-slate-400">Legacy uploads</span>
                        <span className="text-sm font-semibold text-white tabular-nums">
                          {(billingInfo.usage?.customImagesUploaded ?? 0)} / {(billingInfo.usage?.monthlyCustomImageLimit ?? billingInfo.pricing.customImageUploadsPerCycle)}
                        </span>
                      </div>
                      <div className="mt-3 h-2 overflow-hidden rounded-full bg-slate-800">
                        <div className="h-full rounded-full bg-emerald-400" style={{ width: Math.min(100, ((billingInfo.usage?.customImagesUploaded ?? 0) / Math.max(1, billingInfo.usage?.monthlyCustomImageLimit ?? billingInfo.pricing.customImageUploadsPerCycle)) * 100) + '%' }} />
                      </div>
                    </div>
                  </div>
                  <p className="text-[11px] leading-relaxed text-slate-500">
                    Restaurant photos stay private until you assign a processed photo to a menu. They never enter the public library.
                  </p>
                  <button type="button" onClick={() => { setRoleView('restaurant_owner'); setActiveTab('processor'); }}
                    className="rounded-lg bg-slate-800 px-4 py-2 text-xs font-semibold text-white hover:bg-slate-700">
                    Upload custom menu images
                  </button>
                </section>

                <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 sm:p-6 space-y-4">
                  <div className="flex flex-wrap items-start justify-between gap-3">
                    <div>
                      <h3 className="text-base font-semibold text-white">Your API key</h3>
                      <p className="mt-1 text-xs text-slate-400">Use it only on your backend. Never expose it in browser JavaScript or a public mobile app.</p>
                    </div>
                    {issuedApiKey && (
                      <button type="button" onClick={() => void navigator.clipboard.writeText(issuedApiKey)}
                        className="inline-flex items-center gap-1.5 rounded-lg bg-slate-800 px-3 py-2 text-xs font-semibold text-white hover:bg-slate-700">
                        <Copy className="h-3.5 w-3.5" /> Copy key
                      </button>
                    )}
                  </div>
                  <div className="rounded-xl border border-slate-800 bg-slate-950 p-3">
                    <code className="break-all text-xs text-emerald-300">
                      {issuedApiKey || billingInfo.apiKey?.prefix || 'No API key generated yet.'}
                    </code>
                  </div>
                  {billingInfo.apiKey && !issuedApiKey && (
                    <p className="text-[11px] text-slate-500">For security, the full key is not stored or shown again. Rotate it if you lose it.</p>
                  )}
                  {issuedApiKey && <p className="text-[11px] text-amber-300">Copy and store this key now. It will not be displayed again after you leave this session.</p>}
                  <div className="rounded-xl border border-slate-800 bg-slate-950 p-4 space-y-2">
                    <p className="text-xs font-semibold text-white">Backend integration example</p>
                    <pre className="overflow-x-auto whitespace-pre-wrap text-[11px] leading-relaxed text-sky-200">{`const response = await fetch("https://food-img.acropin.com/api/v1/library?q=pizza", {
  headers: {
    Authorization: "Bearer " + process.env.ACROPIN_API_KEY,
    "X-Acropin-Domain": "menu.example.com"
  }
});
const data = await response.json();`}</pre>
                    <p className="text-[11px] text-slate-500">Register and verify menu.example.com below. Your backend forwards the signed image URL to your menu frontend.</p>
                  </div>
                </section>

                <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 sm:p-6 space-y-4">
                  <div>
                    <h3 className="text-base font-semibold text-white">Verified websites</h3>
                    <p className="mt-1 text-xs text-slate-400">Only registered domains can load clean subscription images. Add a DNS TXT record to prove domain ownership.</p>
                  </div>
                  <div className="flex flex-col sm:flex-row gap-2">
                    <input type="text" value={domainInput} onChange={(event) => setDomainInput(event.target.value)}
                      placeholder="menu.example.com"
                      className="min-h-11 flex-1 rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-white placeholder:text-slate-600" />
                    <button type="button" disabled={domainBusy || !domainInput.trim()} onClick={() => void handleAddDomain()}
                      className="min-h-11 rounded-lg bg-slate-700 px-4 text-xs font-semibold text-white hover:bg-slate-600 disabled:opacity-50">
                      {domainBusy ? 'Saving…' : 'Add domain'}
                    </button>
                  </div>
                  {domainNotice && <p role="status" className="break-all rounded-lg border border-amber-500/30 bg-amber-500/10 px-3 py-2 text-xs text-amber-200">{domainNotice}</p>}
                  <div className="space-y-3">
                    {billingInfo.domains.length === 0 ? (
                      <p className="rounded-lg bg-slate-950 p-4 text-xs text-slate-500">No domains added yet.</p>
                    ) : billingInfo.domains.map((domain) => (
                      <div key={domain.id} className="rounded-xl border border-slate-800 bg-slate-950 p-4 space-y-2">
                        <div className="flex flex-wrap items-center justify-between gap-2">
                          <div className="flex items-center gap-2">
                            <span className="text-sm font-semibold text-white">{domain.hostname}</span>
                            <span className={domain.verified_at
                              ? 'rounded-full bg-emerald-500/15 px-2 py-0.5 text-[10px] font-semibold text-emerald-300'
                              : 'rounded-full bg-amber-500/15 px-2 py-0.5 text-[10px] font-semibold text-amber-300'}>
                              {domain.verified_at ? 'Verified' : 'Pending DNS'}
                            </span>
                          </div>
                          <div className="flex gap-2">
                            {!domain.verified_at && (
                              <button type="button" disabled={domainBusy} onClick={() => void handleVerifyDomain(domain.id)}
                                className="rounded-lg bg-emerald-600 px-3 py-1.5 text-[11px] font-semibold text-white hover:bg-emerald-500 disabled:opacity-50">
                                Verify
                              </button>
                            )}
                            <button type="button" onClick={() => void handleDeleteDomain(domain.id)}
                              className="rounded-lg border border-slate-700 px-3 py-1.5 text-[11px] text-slate-300 hover:bg-slate-800">
                              Remove
                            </button>
                          </div>
                        </div>
                        {!domain.verified_at && (
                          <div className="rounded-lg bg-slate-900 p-3 text-[11px] text-slate-400 space-y-1">
                            <p>TXT name: <code className="break-all text-slate-200">_acropin-verification.{domain.hostname}</code></p>
                            <p>TXT value: <code className="break-all text-slate-200">acropin-verification={domain.verification_token}</code></p>
                          </div>
                        )}
                      </div>
                    ))}
                  </div>
                </section>

              </>
            )}
            {billingInfo && (
                              <section className="rounded-2xl border border-slate-800 bg-slate-900/80 p-5 sm:p-6 space-y-3">
                                <div>
                                  <h3 className="text-base font-semibold text-white">Payment history</h3>
                                  <p className="mt-1 text-xs text-slate-400">Recent Razorpay subscription charges recorded by Acropin.</p>
                                </div>
                                {(billingInfo.payments || []).length === 0 ? (
                                  <p className="rounded-lg bg-slate-950 p-4 text-xs text-slate-500">No subscription payment has been recorded yet.</p>
                                ) : (
                                  <div className="overflow-x-auto rounded-xl border border-slate-800">
                                    <table className="w-full min-w-[680px] text-left text-xs">
                                      <thead className="bg-slate-950 text-slate-400">
                                        <tr>
                                          <th className="px-3 py-2.5 font-medium">Date</th>
                                          <th className="px-3 py-2.5 font-medium">Payment</th>
                                          <th className="px-3 py-2.5 font-medium">Amount</th>
                                          <th className="px-3 py-2.5 font-medium">Refunded</th>
                                          <th className="px-3 py-2.5 font-medium">Status</th>
                                        </tr>
                                      </thead>
                                      <tbody>
                                        {billingInfo.payments.map((payment) => (
                                          <tr key={payment.razorpay_payment_id} className="border-t border-slate-800 text-slate-300">
                                            <td className="px-3 py-2.5">{new Date((payment.paid_at || Math.floor(Date.parse(payment.created_at) / 1000)) * 1000).toLocaleDateString()}</td>
                                            <td className="px-3 py-2.5 font-mono">{payment.razorpay_payment_id}</td>
                                            <td className="px-3 py-2.5 tabular-nums">₹{(payment.amount_paise / 100).toFixed(2)}</td>
                                            <td className="px-3 py-2.5 tabular-nums">
                                              {payment.amount_refunded_paise > 0 ? `₹${(payment.amount_refunded_paise / 100).toFixed(2)}` : '—'}
                                            </td>
                                            <td className="px-3 py-2.5">
                                              {payment.refund_status === 'full' ? 'Refunded' :
                                                payment.refund_status === 'partial' ? 'Partially refunded' : payment.status}
                                            </td>
                                          </tr>
                                        ))}
                                      </tbody>
                                    </table>
                                  </div>
                                )}
                              </section>
            )}
          </div>
        )}

        {/* TAB: ADMIN SUBSCRIPTION & CUSTOMER OVERVIEW */}
        {activeTab === 'admin_subscriptions' && isAdmin && (
          <section className="space-y-5">
            <div className="flex flex-wrap items-center justify-between gap-3">
              <div>
                <h2 className="text-xl font-bold text-white">Customer subscriptions</h2>
                <p className="mt-1 text-xs text-slate-400">Razorpay {adminSubscriptionsMode.toUpperCase()} mode · Customer access, usage and renewals.</p>
              </div>
              <button type="button" onClick={() => void fetchAdminSubscriptions()} disabled={adminSubscriptionsLoading}
                className="inline-flex min-h-10 items-center gap-2 rounded-lg border border-slate-700 px-3 py-2 text-xs font-semibold text-slate-200 hover:bg-slate-800 disabled:opacity-50">
                <RefreshCw className="h-3.5 w-3.5" /> {adminSubscriptionsLoading ? 'Refreshing…' : 'Refresh'}
              </button>
            </div>
            {adminSubscriptionsError && <p role="alert" className="rounded-lg border border-rose-500/30 bg-rose-950/30 p-3 text-xs text-rose-200">{adminSubscriptionsError}</p>}
            <div className="grid grid-cols-2 gap-3 sm:grid-cols-4">
              <div className="rounded-xl border border-slate-800 bg-slate-900 p-4"><p className="text-[11px] text-slate-400">Subscriptions</p><p className="mt-1 text-2xl font-bold text-white">{adminSubscriptions.length}</p></div>
              <div className="rounded-xl border border-slate-800 bg-slate-900 p-4"><p className="text-[11px] text-slate-400">Active</p><p className="mt-1 text-2xl font-bold text-emerald-300">{adminSubscriptions.filter((item) => ['active', 'resumed'].includes(item.status)).length}</p></div>
              <div className="rounded-xl border border-slate-800 bg-slate-900 p-4"><p className="text-[11px] text-slate-400">Pending / Halted</p><p className="mt-1 text-2xl font-bold text-amber-300">{adminSubscriptions.filter((item) => ['created', 'authenticated', 'pending', 'halted'].includes(item.status)).length}</p></div>
              <div className="rounded-xl border border-slate-800 bg-slate-900 p-4"><p className="text-[11px] text-slate-400">Recorded payments</p><p className="mt-1 text-2xl font-bold text-white">{adminSubscriptions.reduce((total, item) => total + Number(item.payment_count || 0), 0)}</p></div>
            </div>
            <section className="rounded-2xl border border-slate-800 bg-slate-900 p-5 space-y-4">
              <div>
                <h3 className="text-base font-semibold text-white">Default quotas for new subscriptions</h3>
                <p className="mt-1 text-xs leading-relaxed text-slate-400">
                  These allowances remain provisional until the customer package is finalized. Changes apply to new subscriptions only; existing subscriptions retain their saved limits.
                </p>
              </div>
              <div className="grid grid-cols-1 gap-3 sm:grid-cols-2">
                <label className="space-y-1 text-xs text-slate-300">
                  Monthly API requests
                  <input type="number" min={1} max={1000000} step={1}
                    value={adminQuotaDraft.monthlyRequestsLimit}
                    onChange={(event) => setAdminQuotaDraft((current) => ({ ...current, monthlyRequestsLimit: Number(event.target.value) }))}
                    className="min-h-10 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-white" />
                </label>
                <label className="space-y-1 text-xs text-slate-300">
                  Custom image uploads per cycle
                  <input type="number" min={0} max={10000} step={1}
                    value={adminQuotaDraft.monthlyImageUploadLimit}
                    onChange={(event) => setAdminQuotaDraft((current) => ({ ...current, monthlyImageUploadLimit: Number(event.target.value) }))}
                    className="min-h-10 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-sm text-white" />
                </label>
              </div>
              <div className="flex flex-wrap items-center gap-3">
                <button type="button" disabled={adminQuotaSaving}
                  onClick={() => void handleSaveAdminQuotaSettings()}
                  className="min-h-10 rounded-lg bg-amber-500 px-4 py-2 text-xs font-semibold text-slate-950 hover:bg-amber-400 disabled:opacity-50">
                  {adminQuotaSaving ? 'Saving…' : 'Save defaults'}
                </button>
                <span className="text-[11px] text-slate-400">
                  Current setting: {adminQuotaSettings.source === 'admin-configured' ? 'Admin configured' : 'Provisional default'}
                  {adminQuotaSettings.updatedAt ? ` · Updated ${new Date(adminQuotaSettings.updatedAt).toLocaleString()}` : ''}
                </span>
              </div>
              {adminQuotaMessage && <p role="status" className="text-xs text-slate-300">{adminQuotaMessage}</p>}
            </section>
            <div className="overflow-x-auto rounded-2xl border border-slate-800 bg-slate-900">
              <table className="w-full min-w-[980px] text-left text-xs">
                <thead className="bg-slate-950 text-slate-400">
                  <tr>
                    <th className="px-4 py-3 font-medium">Customer</th>
                    <th className="px-4 py-3 font-medium">Status</th>
                    <th className="px-4 py-3 font-medium">Usage this cycle</th>
                    <th className="px-4 py-3 font-medium">Domains</th>
                    <th className="px-4 py-3 font-medium">API key</th>
                    <th className="px-4 py-3 font-medium">Next charge / end</th>
                    <th className="px-4 py-3 font-medium">Payments</th>
                  </tr>
                </thead>
                <tbody>
                  {adminSubscriptions.map((item) => (
                    <tr key={item.id} className="border-t border-slate-800 align-top text-slate-300">
                      <td className="px-4 py-3">
                        <p className="font-semibold text-white">{item.customer.name}</p>
                        <p className="mt-1 text-[11px] text-slate-400">{item.customer.email || item.customer.login || item.owner_id}</p>
                      </td>
                      <td className="px-4 py-3">
                        <span className="rounded-full bg-slate-800 px-2 py-1 text-[10px] font-semibold uppercase">{item.status}</span>
                        <p className="mt-1 text-[10px] text-slate-500">{item.razorpay_mode}</p>
                      </td>
                      <td className="px-4 py-3 tabular-nums">
                        {(item.api_requests_used || 0).toLocaleString()} / {item.monthly_requests_limit.toLocaleString()} requests
                        <p className="mt-1 text-[11px] text-slate-400">{(item.image_deliveries_used || 0).toLocaleString()} image deliveries</p>
                        <p className="mt-1 text-[11px] text-slate-400">{item.custom_images_uploaded || 0} / {item.monthly_image_upload_limit} custom uploads</p>
                      </td>
                      <td className="px-4 py-3">{item.verified_domain_count}</td>
                      <td className="px-4 py-3 font-mono">{item.api_key_prefix || 'Not generated'}</td>
                      <td className="px-4 py-3">{item.current_end ? new Date(item.current_end * 1000).toLocaleDateString() : 'Pending authorization'}</td>
                      <td className="px-4 py-3 tabular-nums">{item.payment_count}</td>
                    </tr>
                  ))}
                  {!adminSubscriptions.length && !adminSubscriptionsLoading && (
                    <tr><td colSpan={7} className="px-4 py-8 text-center text-slate-500">No customer subscriptions found in this Razorpay mode.</td></tr>
                  )}
                </tbody>
              </table>
            </div>
          </section>
        )}

        {/* TAB 1: EXCEL-LIKE SPREADSHEET INVENTORY */}
        {activeTab === 'inventory' && (
          <InventoryExcelTable
            rows={datasetData?.rows || []}
            totalCount={datasetData?.totalTargetDishes || 0}
            completedCount={datasetData?.completedCount || 0}
            missingCount={datasetData?.missingCount || 0}
            pendingCount={datasetData?.pendingCount || 0}
            coveragePercent={datasetData?.coveragePercent || 0}
            inventoryReady={datasetData !== null && !isLoadingDataset}
            isLoading={isLoadingDataset}
            onRefresh={fetchDataset}
            onSelectForContribution={handleSelectForContribution}
            onInspectMetadata={(asset) => setInspectingAsset(asset)}
            onViewVariants={(asset) => setViewingVariantsAsset(asset)}
            onDeleteTarget={handleDeleteTarget}
            onImportCsvOrExcel={handleImportCsvOrExcel}
            onAddTargetDish={handleAddTargetDish}
            readOnly={!isAdmin}
          />
        )}

        {activeTab === 'contributors' && isAdmin && <ContributorAccessPanel />}

        {activeTab === 'leaderboard' && <ContributorLeaderboard />}

        {/* TAB 2: IMAGE PROCESSOR & CONTRIBUTOR DROP ZONE */}
        {accessState === 'authenticated' && activeTab === 'processor' && currentContributor?.provider === 'google' && !isAdmin && <RestaurantPhotos key={currentContributor.id} />}
        {accessState === 'authenticated' && activeTab === 'processor' && (currentContributor?.provider !== 'google' || isAdmin) && (
          <div className="max-w-4xl mx-auto space-y-6">
            <div className="rounded-xl border border-slate-800 bg-slate-900 p-4 sm:p-6">
              <div className="mb-4 space-y-3">
                <div className="flex flex-wrap items-center justify-between gap-2">
                  <h2 className="flex items-center gap-2 text-base font-semibold text-slate-100">
                    <Upload className="h-5 w-5 text-sky-400" /> Submit dish photos
                  </h2>
                  {!isAdmin && currentContributor?.todayCount !== undefined && (
                    <span role="status" className="rounded-full bg-sky-950 px-3 py-1 text-xs font-medium text-sky-200">
                      Today (UTC) · {currentContributor.contributionDay === today ? currentContributor.todayCount : 0} submitted
                    </span>
                  )}
                </div>
                <p className="text-sm leading-5 text-slate-300">
                  {inputMode === 'bulk' ? 'Choose a dish for each photo. ' : inputMode === 'url' ? 'Paste an image link and enter the dish name. ' : 'Choose a photo and enter the dish name. '}
                  Confirm your rights and submit for review. We remove camera metadata automatically.
                </p>
                <div className="grid grid-cols-3 gap-1 rounded-lg border border-slate-800 bg-slate-950 p-1 text-xs">
                  {(['upload', 'bulk', 'url'] as const).map(mode => (
                    <button key={mode} type="button" disabled={isProcessing} aria-pressed={inputMode === mode}
                      onClick={() => { setInputMode(mode); setLastResult(null); setErrorMessage(null); }}
                      className={`min-h-11 rounded-md font-medium ${inputMode === mode ? 'bg-sky-950 text-sky-200' : 'text-slate-400 hover:text-white'}`}>
                      {{ upload: 'One photo', bulk: 'Multiple', url: 'Image URL' }[mode]}
                    </button>
                  ))}
                </div>
                {inputMode !== 'url' && (
                  <p className="text-xs leading-5 text-slate-300">
                    <strong className="text-sky-300">On your phone</strong> · Save photos in Pictures or Gallery.
                    If a photo is in Downloads, move it to Pictures in your Files app, then select it here.
                  </p>
                )}
              </div>

              <form onSubmit={handleProcessAndSubmit}>
                <fieldset disabled={isProcessing} className="min-w-0 space-y-4">
                {/* File Drop Zone, Bulk Upload, or URL Input */}
                {inputMode === 'bulk' ? (
                  <div className="border-2 border-dashed border-slate-800 bg-slate-950 rounded-xl p-6 text-center space-y-4">
                    <p className="text-sm font-medium text-slate-200">
                      Select multiple dish photos · Max 2.2 MB each
                      {dishTitle && !bulkFiles.length && <span className="block text-xs text-sky-300 mt-1">
                        First photo: {dishTitle}. Check each match before submitting.
                      </span>}
                    </p>
                    <label className="inline-flex items-center gap-2 px-4 py-2.5 rounded-xl bg-sky-600 hover:bg-sky-500 text-white text-xs font-semibold cursor-pointer">
                      <Upload className="w-4 h-4" />
                      Choose Multiple Images
                      <input
                        type="file"
                        accept="image/*"
                        multiple
                        className="hidden"
                        disabled={isProcessing}
                        onChange={async (e) => {
                          const files = Array.from(e.target.files || []);
                          e.target.value = '';
                          if (!files.length) return;
                          setIsProcessing(true);
                          setBulkFiles([]);
                          try {
                            const invalid = files.filter(file => photoError(file));
                            const eligible = files.filter(file => !photoError(file));
                            const valid = await distinctPhotos(eligible);
                            const repeats = eligible.length - valid.length;
                            // Never shift the selected dish onto another file if the first is invalid.
                            setBulkFiles(batchPhotos(valid, valid[0] === files[0] ? dishTitle : ''));
                            setBulkWarning([
                              repeats ? repeats + ' duplicate photo(s) skipped.' : '',
                              invalid.length ? invalid.length + ' excluded. ' + invalid[0].name + ' — ' + photoError(invalid[0]) : '',
                            ].filter(Boolean).join(' ') || null);
                            setErrorMessage(null);
                            setBulkProgress(null);
                          } catch {
                            setBulkWarning('Cannot read the selected photos. Choose them again.');
                          } finally {
                            setIsProcessing(false);
                          }
                        }}
                      />
                    </label>
                    {bulkWarning && <p role="alert" className="text-xs text-amber-300">{bulkWarning}</p>}
                    {bulkFiles.length > 0 && (
                      <div className="space-y-3 text-left max-w-md mx-auto">
                        <p className="text-xs text-slate-300 font-medium">{bulkFiles.length} image(s) selected:</p>
                        <p className="text-xs text-slate-400">Type a new dish name to add it to inventory after approval.</p>
                        <BatchInventory rows={datasetData?.rows} />
                        <ul className="max-h-80 overflow-y-auto space-y-3 text-xs bg-slate-900 rounded-lg p-3 border border-slate-800">
                          {bulkFiles.map(({ file, name }, idx) => (
                            <li key={idx} className="flex items-center gap-3">
                              <BatchThumbnail file={file} />
                              <label className="min-w-0 flex-1">
                                <span className="block truncate text-slate-400">{idx + 1}. {file.name}</span>
                                <input list="batch-inventory" value={name} disabled={isProcessing} required
                                  placeholder="Select or type a dish name"
                                  aria-label={`Dish for photo ${idx + 1}`}
                                  onChange={event => {
                                    const value = event.target.value;
                                    setBulkFiles(previous => previous.map((photo, i) => i === idx ? { ...photo, name: value } : photo));
                                    setErrorMessage(null);
                                  }}
                                  className="mt-1 min-h-11 w-full rounded-lg border border-slate-700 bg-slate-950 px-3 text-slate-100" />
                              </label>
                            </li>
                          ))}
                        </ul>
                        <p className="text-xs text-slate-400">Confirm the license and rights below, then submit all photos.</p>
                      </div>
                    )}
                  </div>
                ) : inputMode === 'upload' ? (
                  <div
                    onDragOver={(e) => {
                      e.preventDefault();
                      setIsDragOver(true);
                    }}
                    onDragLeave={() => setIsDragOver(false)}
                    onDrop={handleDrop}
                    className={`border-2 border-dashed rounded-xl p-4 sm:p-8 text-center transition-all ${
                      isDragOver
                        ? 'border-sky-400 bg-sky-950/20'
                        : file
                        ? 'border-emerald-500/50 bg-emerald-950/10'
                        : 'border-slate-800 bg-slate-950 hover:border-slate-700'
                    }`}
                  >
                    {selectionError && <p role="alert" className="mb-3 text-sm text-amber-300">{selectionError}</p>}
                    {filePreview ? (
                      <div className="flex flex-col items-center gap-3">
                        <img
                          src={filePreview}
                          alt="Preview"
                          className="w-32 h-32 object-contain rounded-xl shadow-lg border border-slate-700"
                        />
                        <div className="text-xs text-slate-300">
                          {dishTitle && <p className="text-sm font-semibold text-emerald-400">{dishTitle}</p>}
                          <span className="break-all">{file?.name}</span> (
                          {file ? (file.size / 1024).toFixed(1) : 0} KB)
                        </div>
                        <label className="cursor-pointer text-xs text-sky-400 hover:text-sky-300 underline font-medium">
                          Choose different file · Max 2.2 MB
                          <input type="file" accept="image/*" onChange={handleFileSelect} className="hidden" />
                        </label>
                      </div>
                    ) : (
                      <div className="flex flex-col items-center gap-3">
                        <label className="relative inline-flex min-h-11 cursor-pointer items-center gap-2 rounded-lg bg-sky-600 px-5 text-sm font-semibold text-white focus-within:ring-2">
                          <Upload className="h-4 w-4" /> Choose photo
                          <input type="file" accept="image/*" onChange={handleFileSelect} className="absolute inset-0 w-full cursor-pointer opacity-0" />
                        </label>
                        <p className="text-xs text-slate-400">Up to 2.2 MB per photo<span className="hidden sm:inline"> · Or drop a file here</span></p>
                      </div>
                    )}
                  </div>
                ) : (
                  <div>
                    <label className="block text-xs font-medium text-slate-300 mb-1">Image URL * · Max 2.2 MB per photo</label>
                    <div className="relative">
                      <LinkIcon className="w-4 h-4 text-slate-500 absolute left-3 top-1/2 -translate-y-1/2" />
                      <input
                        type="url"
                        placeholder="HTTPS URL to the image"
                        value={imageUrl}
                        onChange={(e) => { setLastResult(null); setImageUrl(e.target.value); }}
                        className="w-full bg-slate-950 border border-slate-800 rounded-lg pl-9 pr-3 py-2 text-xs text-slate-200 focus:outline-hidden focus:border-sky-500"
                      />
                    </div>
                  </div>
                )}

                {inputMode !== 'bulk' && <>
                {/* Dish identity comes from a selected imported menu row or custom dish name. */}
                <div className="rounded-xl border border-slate-800 bg-slate-950 p-4 space-y-3">
                  <div className="flex flex-wrap items-center justify-between gap-3">
                    <div className="min-w-0">
                      <p className="text-[11px] font-medium uppercase tracking-wide text-slate-400">Dish / Menu Item *</p>
                      {selectedTarget ? (
                        <>
                          <p className="mt-1 truncate text-sm font-semibold text-slate-100">{selectedTarget.name}</p>
                          <p className="mt-0.5 break-all font-mono text-[11px] text-emerald-400">{selectedTarget.universalSlug}</p>
                          <p className="mt-1 text-[11px] text-slate-500">{selectedTarget.category}{selectedTarget.region ? ` · ${selectedTarget.region}` : ''}</p>
                        </>
                      ) : (
                        <p className="mt-1 text-xs text-slate-400">Choose a dish from the food list below or enter a dish name.</p>
                      )}
                    </div>
                    {selectedTarget && (
                      <button type="button" disabled={isProcessing}
                        className="min-h-10 rounded-lg bg-emerald-900/40 px-3 text-xs font-semibold text-emerald-300"
                        onClick={() => {
                          setSelectedTargetId('');
                          setCustomDishName('');
                          setLastResult(null);
                          setErrorMessage(null);
                          requestAnimationFrame(() => document.getElementById('new-dish-name')?.focus());
                        }}>
                        + Add new dish
                      </button>
                    )}
                    <button
                      type="button"
                      onClick={() => setActiveTab('inventory')}
                      className="min-h-9 shrink-0 rounded-lg border border-slate-700 px-3 text-xs font-medium text-sky-300 hover:bg-slate-800"
                    >
                      Open Menu Inventory
                    </button>
                  </div>

                  {Array.isArray(datasetData?.rows) && datasetData.rows.length > 0 && (
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">Select from Food List ({datasetData.missingCount} missing)</label>
                      <select
                        value={selectedTargetId}
                        onChange={(e) => {
                          setLastResult(null);
                          setErrorMessage(null);
                          setSelectedTargetId(e.target.value);
                          if (e.target.value) setCustomDishName('');
                        }}
                        className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-hidden focus:border-sky-500"
                      >
                        <option value="">-- Choose a dish from inventory --</option>
                        {datasetData.rows
                          .filter((r) => r.status === 'missing')
                          .map((r) => (
                            <option key={r.id} value={r.id}>
                              {r.priority ? '★ ' : ''}{r.name} ({r.category}{r.dietary !== 'unknown' ? ` · ${r.dietary}` : ''})
                            </option>
                          ))}
                      </select>
                    </div>
                  )}

                  {!selectedTarget && (
                    <div>
                      <label htmlFor="new-dish-name" className="block text-xs font-semibold text-emerald-300 mb-1">Missing from inventory? Add a new dish</label>
                      <input id="new-dish-name" aria-describedby="new-dish-help"
                        type="text"
                        placeholder="e.g., Paneer Butter Masala, Masala Dosa..."
                        value={customDishName}
                        onChange={(e) => { setErrorMessage(null); setLastResult(null); setCustomDishName(e.target.value); }}
                        className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-2 text-xs text-slate-200 focus:outline-hidden focus:border-sky-500"
                      />
                      <p id="new-dish-help" className="mt-1.5 text-xs text-slate-400">Submit the name with your photo. Once the owner approves it, the dish appears in inventory and the gallery.</p>
                    </div>
                  )}
                </div>

                {dishTitle && <DishPrompt key={dishTitle} name={dishTitle} />}
                </>}

                {/* Contributor and rights metadata */}
                <div className="p-4 rounded-xl bg-slate-950 border border-slate-800 space-y-3">
                  <span className="flex items-center gap-1.5 text-xs font-medium text-slate-200">
                    <User className="w-4 h-4 text-sky-400" />
                    Image usage and rights
                  </span>

                  <div className="grid grid-cols-1 sm:grid-cols-2 gap-3 text-xs">
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">{currentContributor?.provider === 'google' ? 'Google contributor' : 'GitHub contributor'}</label>
                      {currentContributor ? (
                        <div className="flex min-h-9 items-center gap-2 rounded-lg border border-slate-800 bg-slate-900 px-3 text-xs text-slate-200">
                          {currentContributor.avatarUrl && <img src={currentContributor.avatarUrl} alt="" className="h-5 w-5 rounded-full" />}
                          {currentContributor.profileUrl
                            ? <a href={currentContributor.profileUrl} target="_blank" rel="noreferrer" className="min-w-0 truncate text-sky-300 hover:underline">@{currentContributor.login}</a>
                            : <span>{currentContributor.name || currentContributor.login}</span>}
                          <span className="ml-auto text-[10px] text-emerald-300">Verified</span>
                        </div>
                      ) : (
                        <input
                          type="text"
                          value={contributorGitHub}
                          onChange={(e) => setContributorGitHub(e.target.value)}
                          placeholder="GitHub username"
                          className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-1.5 text-xs text-slate-200 focus:outline-hidden"
                        />
                      )}
                    </div>
                    <div>
                      <label htmlFor="contribution-license" className="block text-[11px] text-slate-400 mb-1">Image rights / usage *</label>
                      <select
                        id="contribution-license"
                        value={effectiveContributionLicense}
                        onChange={(e) => setLicenseType(e.target.value as ContributionLicense)}
                        required
                        disabled={isPrivateCustomerUpload}
                        className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-1.5 text-xs text-slate-200 focus:outline-hidden disabled:opacity-80"
                      >
                        {isPrivateCustomerUpload ? (
                          <option value="CUSTOMER_PRIVATE">Customer-owned · Private to your restaurant</option>
                        ) : (
                          <>
                            <option value="">Select a license</option>
                            <option value="CC0">CC0-1.0</option>
                            <option value="CC-BY-4.0">CC-BY-4.0</option>
                          </>
                        )}
                      </select>
                    </div>
                  </div>

                  <p className="text-[11px] leading-relaxed text-slate-500">
                    {isPrivateCustomerUpload
                      ? 'Private customer images stay isolated to your restaurant account. Acropin may process and optimize the image for your menu, but it will not enter the public shared library.'
                      : 'Public shared-library images require CC0-1.0 or CC-BY-4.0 rights and team review before release.'}
                  </p>

                  {effectiveContributionLicense === 'CC-BY-4.0' && (
                    <div>
                      <label className="block text-[11px] text-slate-400 mb-1">Required attribution *</label>
                      <input
                        type="text"
                        value={requiredAttribution}
                        onChange={(e) => setRequiredAttribution(e.target.value)}
                        placeholder="Creator, title, source, and license"
                        required
                        className="w-full bg-slate-900 border border-slate-800 rounded-lg px-3 py-1.5 text-xs text-slate-200 focus:outline-hidden"
                      />
                    </div>
                  )}

                  {customerUpload && (
                    <label className="flex items-start gap-2 rounded-lg border border-amber-500/25 bg-amber-500/5 p-3 text-xs text-slate-200 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={allowPublicUse}
                        onChange={(e) => {
                          setAllowPublicUse(e.target.checked);
                          setRightsAttested(false);
                        }}
                        className="mt-0.5 rounded border-slate-700 bg-slate-900 text-amber-500"
                      />
                      <span>
                        <strong className="text-amber-300">Allow public library use:</strong> Also allow Acropin to feature this dish photo in the public shared library after team review. Leave unchecked to keep it private to your restaurant only.
                      </span>
                    </label>
                  )}

                  <label className="flex items-start gap-2 text-xs text-slate-300">
                    <input
                      type="checkbox"
                      checked={rightsAttested}
                      onChange={(e) => setRightsAttested(e.target.checked)}
                      required
                      className="mt-0.5 rounded border-slate-700 text-emerald-500 focus:ring-0"
                    />
                    <span>
                      {isPrivateCustomerUpload
                        ? 'I own this image or have permission for Acropin to process and display it privately for my restaurant.'
                        : 'I created this image or have permission to redistribute it under the selected Creative Commons license.'}
                    </span>
                  </label>

                  {!isAdmin && <p className="border-t border-slate-800/80 pt-3 text-[11px] leading-relaxed text-amber-200/80">
                    Up to {contributorDailyLimit} photos per day. The limit resets at 00:00 UTC. Please submit each photo only once.
                  </p>}

                  {/* Submission target choice */}
                  {isAdmin && inputMode !== 'bulk' && <div className="flex items-center justify-between pt-2 border-t border-slate-800/80">
                    <label className="flex items-center gap-2 text-xs text-slate-300 cursor-pointer">
                      <input
                        type="checkbox"
                        checked={submitDirect}
                        onChange={(e) => setSubmitDirect(e.target.checked)}
                        className="rounded border-slate-700 text-emerald-500 focus:ring-0"
                      />
                      <span>Approve immediately (admin only)</span>
                    </label>
                    <span className="text-[11px] text-slate-500">
                      {submitDirect ? 'Immediate live status' : 'Enters Review Queue'}
                    </span>
                  </div>}
                </div>

                {errorMessage && (
                  <div role="alert" className="break-words p-3 rounded-lg bg-red-950/60 border border-red-800 text-xs text-red-300 flex items-start gap-2">
                    <AlertCircle className="w-4 h-4 text-red-400 shrink-0 mt-0.5" />
                    <span>{errorMessage}</span>
                  </div>
                )}

                {inputMode === 'bulk' && bulkProgress && <p role="status" className="text-xs text-slate-300">{bulkProgress}</p>}
                {/* Submit Button */}
                <div className="flex items-center justify-end gap-3 pt-2">
                  <button
                    type="submit"
                    disabled={isProcessing || (inputMode === 'upload' && !file) || (inputMode === 'bulk' && !bulkFiles.length)}
                    className="min-h-11 w-full sm:w-auto justify-center px-6 py-2.5 bg-gradient-to-r from-emerald-600 to-sky-600 hover:from-emerald-500 hover:to-sky-500 text-white rounded-xl text-xs font-semibold shadow-lg shadow-sky-950/50 flex items-center gap-2 transition-all cursor-pointer disabled:opacity-50"
                  >
                    {isProcessing ? (
                      <>
                        <RefreshCw className="w-4 h-4 animate-spin" />
                        <span>Submitting…</span>
                      </>
                    ) : (
                      <>
                        <Sparkles className="w-4 h-4" />
                        <span>{isAdmin && submitDirect && inputMode !== 'bulk' ? 'Approve and publish' : 'Submit for review'}</span>
                      </>
                    )}
                  </button>
                </div>
                </fieldset>
              </form>
            </div>

            {/* Last Processing Result Card */}
            {lastResult && (
              <div className="rounded-xl border border-emerald-900/50 bg-slate-900 p-4 sm:p-6 space-y-4">
                <div role="status" className="flex items-start gap-2 text-sm text-emerald-300">
                  <CheckCircle2 className="h-5 w-5 shrink-0" />
                  <div className="min-w-0 break-words">
                    <strong>{lastResult.asset.dishName} · {lastResult.asset.approvalStatus === 'approved' ? 'Approved' : 'Submitted for review'}</strong>
                    {lastResult.asset.approvalStatus === 'pending_review' && (
                      <p className="mt-1 text-xs text-slate-300">Your photo is in the review queue. It will be available after the owner approves it. No need to upload it again.</p>
                    )}
                  </div>
                </div>

                <div className="grid grid-cols-1 md:grid-cols-3 gap-4">
                  <div className="flex flex-col items-center justify-center bg-slate-950 p-4 rounded-xl border border-slate-800">
                    <img
                      src={lastResult.asset.publicUrl}
                      alt={lastResult.asset.dishName}
                      className="w-32 h-32 object-contain rounded-lg shadow"
                    />
                    <div className="mt-2 text-xs font-mono text-slate-400 text-center">
                      {lastResult.asset.width}×{lastResult.asset.height} WebP • {(lastResult.asset.byteSize / 1024).toFixed(1)} KB
                    </div>
                  </div>

                  <div className="md:col-span-2 flex flex-wrap items-center gap-2 text-xs">
                    <button onClick={() => setInspectingAsset(lastResult.asset)} className="min-h-11 rounded-lg bg-slate-800 px-3 text-sky-300">Photo details</button>
                    <button onClick={() => setViewingVariantsAsset(lastResult.asset)} className="min-h-11 rounded-lg bg-slate-800 px-3 text-sky-300">View photo</button>
                    <button onClick={() => setActiveTab('inventory')} className="min-h-11 rounded-lg bg-sky-600 px-3 text-white">Back to inventory</button>
                  </div>
                </div>
              </div>
            )}
          </div>
        )}

        {/* TAB 3: ORGANIZER REVIEW QUEUE */}
        {isAdmin && activeTab === 'queue' && (
          <ReviewQueueView
            pendingAssets={pendingAssets}
            isLoading={isLoadingQueue}
            onRefresh={fetchReviewQueue}
            onDecision={handleReviewDecision}
            onViewVariants={(asset) => setViewingVariantsAsset(asset)}
          />
        )}

        {/* TAB 4: CATALOG ASSETS GALLERY */}
        {activeTab === 'assets' && (
          <div className="space-y-6">
            <div className="flex items-center justify-between">
              <div>
                <h2 className="text-base font-semibold text-slate-100">Live Food Image Asset Library</h2>
                <p className="text-xs text-slate-400 mt-0.5">
                  Approved WebP assets with short cache lifetimes so license revocations can take effect.
                </p>
              </div>
              <div className="relative w-64">
                <Search className="w-4 h-4 text-slate-400 absolute left-3 top-1/2 -translate-y-1/2" />
                <input
                  type="text"
                  placeholder="Filter library..."
                  value={assetSearch}
                  onChange={(e) => setAssetSearch(e.target.value)}
                  className="w-full bg-slate-900 border border-slate-800 rounded-lg pl-9 pr-3 py-1.5 text-xs text-slate-200 focus:outline-hidden"
                />
              </div>
            </div>

            <div className="grid grid-cols-2 sm:grid-cols-3 md:grid-cols-4 lg:grid-cols-6 gap-4">
              {catalog
                .filter((a) => !assetSearch || a.dishName.toLowerCase().includes(assetSearch.toLowerCase()))
                .map((asset) => (
                  <div
                    key={asset.id}
                    className="bg-slate-900 border border-slate-800 rounded-xl overflow-hidden hover:border-slate-700 transition-all group"
                  >
                    <div className="relative aspect-square bg-slate-950 overflow-hidden">
                      <LibraryImage
                        src={asset.thumbnailUrl || asset.publicUrl}
                        alt={asset.dishName}
                        className="w-full h-full object-contain transition-transform duration-300"
                      />
                      <button
                        onClick={() => setViewingVariantsAsset(asset)}
                        className="absolute inset-0 bg-black/40 opacity-0 group-hover:opacity-100 flex items-center justify-center text-white text-xs font-medium transition-opacity gap-1"
                      >
                        <Eye className="w-4 h-4" />
                        {asset.acropinMetadata?.variantsAvailable?.length ?? 2} Sizes
                      </button>
                    </div>
                    <div className="p-3 space-y-1">
                      <div className="font-semibold text-slate-100 text-xs truncate" title={asset.dishName}>
                        {asset.dishName}
                      </div>
                      <div className="text-[10px] text-slate-400 font-mono truncate">{asset.universalName}</div>
                      <div className="flex items-center justify-between text-[10px] text-slate-500 pt-1 border-t border-slate-800">
                        <span>{(asset.byteSize / 1024).toFixed(1)} KB</span>
                        <button
                          onClick={() => setInspectingAsset(asset)}
                          className="text-sky-400 hover:text-sky-300"
                          title="Inspect metadata tags"
                        >
                          Tags
                        </button>
                      </div>
                    </div>
                  </div>
                ))}
            </div>
          </div>
        )}
      </main>

      {/* MODALS */}
      {inspectingAsset && (
        <MetadataInspectorModal asset={inspectingAsset} onClose={() => setInspectingAsset(null)} />
      )}

      {viewingVariantsAsset && (
        <VariantPreviewModal asset={viewingVariantsAsset} onClose={() => setViewingVariantsAsset(null)} />
      )}

      {showSignInModal && (
        <div className="fixed inset-0 z-[100] flex items-center justify-center p-4" role="presentation">
          <button aria-label="Close sign-in dialog" className="absolute inset-0 bg-black/75 backdrop-blur-sm" onClick={() => setShowSignInModal(false)} />
          <section role="dialog" aria-modal="true" aria-labelledby="contributor-sign-in-title" className="relative z-10 w-full max-w-md rounded-2xl border border-slate-700 bg-slate-900 p-5 shadow-2xl sm:p-6">
            <button aria-label="Close" onClick={() => setShowSignInModal(false)} className="absolute right-3 top-3 rounded-lg p-2 text-slate-400 hover:bg-slate-800 hover:text-white"><X className="h-4 w-4" /></button>
            <div className="mb-4 flex items-center gap-3 pr-8">
              <img src={chefHatLogo} alt="Acropin" className="h-10 w-10 object-contain" />
              <div>
                <h2 id="contributor-sign-in-title" className="text-base font-semibold text-white">
                  {roleView === 'restaurant_owner' ? 'Restaurant Owner Sign-In' : roleView === 'contributor' ? 'Contributor Sign-In' : 'Library Owner Sign-In'}
                </h2>
              </div>
            </div>
            {signInModalMessage && <p role="alert" className="mb-3 rounded-lg border border-amber-800 bg-amber-950/40 p-3 text-xs leading-relaxed text-amber-200">{signInModalMessage}</p>}
            {accessState === 'blocked' ? (
              <p className="text-sm text-rose-200">This account cannot submit images. Contact the library owner if you think this is an error.</p>
            ) : (
              <div className="space-y-4">
                {roleView !== 'contributor' && googleSignInUrl && (
                  <button onClick={() => beginSignIn('google', googleSignInUrl)} className="flex min-h-12 w-full items-center justify-center rounded-lg bg-amber-600 px-4 py-3 text-sm font-semibold text-white hover:bg-amber-500">
                    Restaurant Owner · Continue with Google
                  </button>
                )}
                {roleView !== 'restaurant_owner' && githubConfigured && (
                  <button onClick={() => beginSignIn('github', githubSignInUrl)} className="flex min-h-12 w-full items-center justify-center gap-2 rounded-lg bg-sky-600 px-4 py-3 text-sm font-semibold text-white hover:bg-sky-500">
                    <Github className="h-4 w-4" /> Contributor · Continue with GitHub
                  </button>
                )}
                {!githubConfigured && !googleSignInUrl && <p className="text-sm text-amber-200">Contributor sign-in is unavailable on this deployment.</p>}
                <p className="text-xs text-slate-500">Library administration is available only to the authorized Google account.</p>
              </div>
            )}
          </section>
        </div>
      )}
    </div>
  );
}

const BatchInventory = React.memo(function BatchInventory({ rows }: { rows?: InventoryTableRow[] }) {
  return <datalist id="batch-inventory">
    {rows?.filter(row => row.status === 'missing').map(row => (
      <option key={row.id} value={row.name}>{row.category}</option>
    ))}
  </datalist>;
});

function BatchThumbnail({ file }: { file: File }) {
  const [src, setSrc] = useState<string>();
  useEffect(() => {
    const url = URL.createObjectURL(file);
    setSrc(url);
    return () => URL.revokeObjectURL(url);
  }, [file]);
  return <img src={src} alt="" loading="lazy" className="h-14 w-14 shrink-0 rounded-lg object-cover" />;
}
