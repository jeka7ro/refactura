import { useEffect } from "react";
import { Toaster } from "@/components/ui/sonner";
import { TooltipProvider } from "@/components/ui/tooltip";
import NotFound from "@/pages/NotFound";
import { Route, Switch, useLocation } from "wouter";
import ErrorBoundary from "./components/ErrorBoundary";
import { ThemeProvider } from "./contexts/ThemeContext";
import DashboardLayout from "./components/DashboardLayout";
import Dashboard from "./pages/Dashboard";
import AllInvoices from "./pages/AllInvoices";

// Simple redirect component — must be a real component so hooks work
function RedirectTo({ to }: { to: string }) {
  const [, navigate] = useLocation();
  useEffect(() => {
    navigate(to, { replace: true });
  }, [to, navigate]);
  return null;
}
import InvoiceDetail from "./pages/InvoiceDetail";
import ReInvoice from "./pages/ReInvoice";
import ReInvoicesSent from "./pages/ReInvoicesSent";
import ReInvoiceDetail from "./pages/ReInvoiceDetail";
import Clients from "./pages/Clients";
import Integrations from "./pages/Integrations";
import Settings from "./pages/Settings";
import Reports from "./pages/Reports";
import CursValutar from "./pages/CursValutar";
import CostCenters from "./pages/CostCenters";
import CostCenterDetail from "./pages/CostCenterDetail";
import ApiKeys from "./pages/ApiKeys";
import Login from "./pages/Login";
import Register from "./pages/Register";
import ResetPassword from "./pages/ResetPassword";
import AdminDashboard from "./pages/AdminDashboard";
import Landing from "./pages/Landing";
import AccountantPortal from "./pages/AccountantPortal";
import SuperAdmin from "./pages/SuperAdmin";
import InvoiceArchive from "./pages/InvoiceArchive";
import ClientDetails from "./pages/ClientDetails";
import EmittedInvoices from "@/pages/EmittedInvoices";
import EmitInvoice from "./pages/EmitInvoice";
import PrintInvoice from "@/pages/PrintInvoice";
import EmittedInvoiceDetail from "@/pages/EmittedInvoiceDetail";
import NIRList from "@/pages/NIRList";
import NIRCreate from "@/pages/NIRCreate";
import DevizeList from "@/pages/DevizeList";
import DevizDetail from "@/pages/DevizDetail";
import ContractsList from "@/pages/ContractsList";
import ContractDetail from "@/pages/ContractDetail";
import ContractCreate from "@/pages/ContractCreate";
import BonuriConsumList from "@/pages/BonuriConsumList";
import BonConsumDetail from "@/pages/BonConsumDetail";
import BonConsumCreate from "@/pages/BonConsumCreate";
import Inventory from "@/pages/Inventory";
import Catalog from "@/pages/Catalog";
import HorecaDashboard from "@/pages/horeca/HorecaDashboard";
import HorecaLocations from "@/pages/horeca/HorecaLocations";
import HorecaMenu from "@/pages/horeca/HorecaMenu";
import HorecaInventory from "@/pages/horeca/HorecaInventory";
import HorecaOrders from "@/pages/horeca/HorecaOrders";
import HorecaDelivery from "@/pages/horeca/HorecaDelivery";
import HorecaTables from "@/pages/horeca/HorecaTables";
import HorecaOrderCreate from "@/pages/horeca/HorecaOrderCreate";
import HorecaKitchenDisplay from "@/pages/horeca/HorecaKitchenDisplay";
import HorecaShift from "@/pages/horeca/HorecaShift";
import HorecaKioskSettings from "@/pages/horeca/HorecaKioskSettings";
import HorecaTestPanel from "@/pages/horeca/HorecaTestPanel";
import KioskApp from "@/pages/kiosk/App.jsx";
import SpvLogs from "@/pages/SpvLogs";
import SpvHub from "@/pages/SpvHub";
import EmailLogs from "@/pages/EmailLogs";
import SagaModule from "@/pages/SagaModule";
import SagaSyncPage from "@/pages/SagaSyncPage";
import BankStatements from "@/pages/BankStatements";
import BankLedger from "@/pages/BankLedger";
import ExternalInvoices from "@/pages/ExternalInvoices";
import ProformeAvizePage from "@/pages/ProformeAvizePage";
import CasaChitantePage from "@/pages/CasaChitantePage";
import FacturiRecurentePlatiPage from "@/pages/FacturiRecurentePlatiPage";
import BonuriDeconturiPage from "@/pages/BonuriDeconturiPage";
import ETransportPage from "@/pages/ETransportPage";
import MultiGestiunePage from "@/pages/MultiGestiunePage";
import TarifeAbonamentePage from "@/pages/TarifeAbonamentePage";
import DocumenteLipsaBancaPage from "@/pages/DocumenteLipsaBancaPage";
import RadarTvaCashFlowPage from "@/pages/RadarTvaCashFlowPage";
import RiscFiscalParteneriPage from "@/pages/RiscFiscalParteneriPage";
import ClientSelfServicePortal from "@/pages/ClientSelfServicePortal";
import InchidereLunaSiWatchdogPage from "@/pages/InchidereLunaSiWatchdogPage";
import PnlSiCreantePage from "@/pages/PnlSiCreantePage";
import LotPlatiSiInboxExternPage from "@/pages/LotPlatiSiInboxExternPage";

import CookieBanner from "@/components/CookieBanner";
import Terms from "@/pages/legal/Terms";
import Privacy from "@/pages/legal/Privacy";
import DPA from "@/pages/legal/DPA";

function Router() {
  return (
    <Switch>
      {/* Public pages - no layout */}
      <Route path="/" component={Landing} />
      <Route path="/landing" component={Landing} />
      <Route path="/login" component={Login} />
      <Route path="/reset-password" component={ResetPassword} />
      <Route path="/register" component={Register} />
      <Route path="/termeni" component={Terms} />
      <Route path="/gdpr" component={Privacy} />
      <Route path="/dpa" component={DPA} />
      <Route path="/admin" component={AdminDashboard} />
      <Route path="/super-admin" component={SuperAdmin} />
      <Route path="/portal-contabil/:token" component={AccountantPortal} />
      <Route path="/contabil/:token" component={AccountantPortal} />
      <Route path="/portal-client/:token" component={ClientSelfServicePortal} />

      {/* Dashboard pages - with layout */}
      <Route path="/dashboard">
        <DashboardLayout>
          <Dashboard />
        </DashboardLayout>
      </Route>
      <Route path="/facturi">
        <DashboardLayout>
          <AllInvoices />
        </DashboardLayout>
      </Route>
      <Route path="/facturi/:id">
        <DashboardLayout>
          <InvoiceDetail />
        </DashboardLayout>
      </Route>
      <Route path="/factura/:id">
        <DashboardLayout>
          <InvoiceDetail />
        </DashboardLayout>
      </Route>
      {/* /facturi-primite redirects to unified page but keep detail route */}
      <Route path="/facturi-primite">
        <DashboardLayout>
          <AllInvoices />
        </DashboardLayout>
      </Route>
      <Route path="/facturi-primite/:id">
        <DashboardLayout>
          <InvoiceDetail />
        </DashboardLayout>
      </Route>
      <Route path="/facturi-emise">
        <RedirectTo to="/facturi-emise-nou" />
      </Route>
      <Route path="/facturi-emise/:id">
        <DashboardLayout>
          <EmittedInvoiceDetail />
        </DashboardLayout>
      </Route>
      <Route path="/facturi-emise-nou">
        <DashboardLayout>
          <EmittedInvoices />
        </DashboardLayout>
      </Route>
      <Route path="/facturi-emise-nou/new">
        <DashboardLayout>
          <EmitInvoice />
        </DashboardLayout>
      </Route>
      <Route path="/facturi-emise-nou/print/:id">
        <PrintInvoice />
      </Route>
      <Route path="/facturi-emise-nou/view/:id">
        <DashboardLayout>
          <EmittedInvoiceDetail />
        </DashboardLayout>
      </Route>
      <Route path="/jurnal-spv">
        <DashboardLayout>
          <SpvLogs />
        </DashboardLayout>
      </Route>
      <Route path="/spv">
        <DashboardLayout>
          <SpvHub />
        </DashboardLayout>
      </Route>
      <Route path="/spv-anaf">
        <DashboardLayout>
          <SpvHub />
        </DashboardLayout>
      </Route>
      <Route path="/evidenta-emailuri">
        <DashboardLayout>
          <EmailLogs />
        </DashboardLayout>
      </Route>
      <Route path="/extrase-cont">
        <DashboardLayout>
          <BankStatements />
        </DashboardLayout>
      </Route>
      <Route path="/extrase-cont/evidenta">
        <DashboardLayout>
          <BankLedger />
        </DashboardLayout>
      </Route>
      <Route path="/evidenta-banca">
        <DashboardLayout>
          <BankLedger />
        </DashboardLayout>
      </Route>
      <Route path="/facturi-externe">
        <DashboardLayout>
          <ExternalInvoices />
        </DashboardLayout>
      </Route>
      <Route path="/email-logs">
        <DashboardLayout>
          <EmailLogs />
        </DashboardLayout>
      </Route>
      <Route path="/facturi-emise-nou/:id">
        <DashboardLayout>
          <EmitInvoice />
        </DashboardLayout>
      </Route>
      <Route path="/facturi-emise-nou/storno/:stornoId">
        <DashboardLayout>
          <EmitInvoice />
        </DashboardLayout>
      </Route>
      <Route path="/re-facturare/:id">
        <DashboardLayout>
          <ReInvoice />
        </DashboardLayout>
      </Route>
      <Route path="/re-facturi">
        <DashboardLayout>
          <ReInvoicesSent />
        </DashboardLayout>
      </Route>
      <Route path="/re-facturi/:id">
        <DashboardLayout>
          <ReInvoiceDetail />
        </DashboardLayout>
      </Route>
      {/* NIR Routes */}
      <Route path="/nir">
        <DashboardLayout>
          <NIRList />
        </DashboardLayout>
      </Route>
      <Route path="/nir/nou/:invoiceId">
        <DashboardLayout>
          <NIRCreate />
        </DashboardLayout>
      </Route>
      <Route path="/nir/nou">
        <DashboardLayout>
          <NIRCreate />
        </DashboardLayout>
      </Route>
      <Route path="/nir/edit/:id">
        <DashboardLayout>
          <NIRCreate />
        </DashboardLayout>
      </Route>
      <Route path="/nir/:id">
        <DashboardLayout>
          <NIRCreate />
        </DashboardLayout>
      </Route>
      <Route path="/devize">
        <DashboardLayout>
          <DevizeList />
        </DashboardLayout>
      </Route>
      <Route path="/devize/catalog">
        <DashboardLayout>
          <Catalog />
        </DashboardLayout>
      </Route>
      <Route path="/devize/:id">
        <DashboardLayout>
          <DevizDetail />
        </DashboardLayout>
      </Route>
      <Route path="/contracte">
        <DashboardLayout>
          <ContractsList />
        </DashboardLayout>
      </Route>
      <Route path="/contracte/new">
        <DashboardLayout>
          <ContractCreate />
        </DashboardLayout>
      </Route>
      <Route path="/contracte/:id">
        <DashboardLayout>
          <ContractDetail />
        </DashboardLayout>
      </Route>
      <Route path="/bonuri-consum">
        <DashboardLayout>
          <BonuriConsumList />
        </DashboardLayout>
      </Route>
      <Route path="/bonuri-consum/new">
        <DashboardLayout>
          <BonConsumCreate />
        </DashboardLayout>
      </Route>
      <Route path="/bonuri-consum/:id">
        <DashboardLayout>
          <BonConsumDetail />
        </DashboardLayout>
      </Route>
      <Route path="/inventory">
        <DashboardLayout>
          <Inventory />
        </DashboardLayout>
      </Route>
      <Route path="/saga">
        <DashboardLayout>
          <SagaModule />
        </DashboardLayout>
      </Route>
      <Route path="/saga-sync">
        <DashboardLayout>
          <SagaSyncPage />
        </DashboardLayout>
      </Route>
      <Route path="/saga/sincronizare">
        <DashboardLayout>
          <SagaSyncPage />
        </DashboardLayout>
      </Route>
      <Route path="/rapoarte">
        <DashboardLayout>
          <Reports />
        </DashboardLayout>
      </Route>
      <Route path="/curs-valutar">
        <DashboardLayout>
          <CursValutar />
        </DashboardLayout>
      </Route>
      <Route path="/clienti">
        <DashboardLayout>
          <Clients />
        </DashboardLayout>
      </Route>
      <Route path="/client/:id">
        <DashboardLayout>
          <ClientDetails />
        </DashboardLayout>
      </Route>
      <Route path="/clients/:id">
        <DashboardLayout>
          <ClientDetails />
        </DashboardLayout>
      </Route>
      <Route path="/clienti/:id">
        <DashboardLayout>
          <ClientDetails />
        </DashboardLayout>
      </Route>
      <Route path="/integrari">
        <DashboardLayout>
          <Integrations />
        </DashboardLayout>
      </Route>
      <Route path="/integrations">
        <DashboardLayout>
          <Integrations />
        </DashboardLayout>
      </Route>
      <Route path="/setari">
        <DashboardLayout>
          <Settings />
        </DashboardLayout>
      </Route>
      <Route path="/centre-cost">
        <DashboardLayout>
          <CostCenters />
        </DashboardLayout>
      </Route>
      <Route path="/centre-cost/:id">
        <DashboardLayout>
          <CostCenterDetail />
        </DashboardLayout>
      </Route>
      <Route path="/api-keys">
        <DashboardLayout>
          <ApiKeys />
        </DashboardLayout>
      </Route>
      <Route path="/arhiva-facturi">
        <DashboardLayout>
          <InvoiceArchive />
        </DashboardLayout>
      </Route>
      <Route path="/re-factura">
        <DashboardLayout>
          <ReInvoice />
        </DashboardLayout>
      </Route>
      <Route path="/404" component={NotFound} />
      {/* ── HORECA MODULE ROUTES ──────────────────────────────── */}
      <Route path="/horeca">
        <DashboardLayout>
          <HorecaDashboard />
        </DashboardLayout>
      </Route>
      <Route path="/horeca/locatii">
        <DashboardLayout>
          <HorecaLocations />
        </DashboardLayout>
      </Route>
      <Route path="/horeca/meniu">
        <DashboardLayout>
          <HorecaMenu />
        </DashboardLayout>
      </Route>
      <Route path="/horeca/gestiune">
        <DashboardLayout>
          <HorecaInventory />
        </DashboardLayout>
      </Route>
      <Route path="/horeca/comenzi">
        <DashboardLayout>
          <HorecaOrders />
        </DashboardLayout>
      </Route>
      <Route path="/horeca/kiosk">
        <DashboardLayout>
          <HorecaKioskSettings />
        </DashboardLayout>
      </Route>
      <Route path="/horeca/test">
        <DashboardLayout>
          <HorecaTestPanel />
        </DashboardLayout>
      </Route>
      <Route path="/horeca/delivery">
        <DashboardLayout>
          <HorecaDelivery />
        </DashboardLayout>
      </Route>
      <Route path="/horeca/mese">
        <DashboardLayout>
          <HorecaTables />
        </DashboardLayout>
      </Route>
      <Route path="/horeca/comenzi/nou">
        <DashboardLayout>
          <HorecaOrderCreate />
        </DashboardLayout>
      </Route>
      <Route path="/horeca/tura">
        <DashboardLayout>
          <HorecaShift />
        </DashboardLayout>
      </Route>
      <Route path="/horeca/kds">
        <DashboardLayout>
          <HorecaKitchenDisplay />
        </DashboardLayout>
      </Route>
      <Route path="/proforme-avize">
        <DashboardLayout>
          <ProformeAvizePage />
        </DashboardLayout>
      </Route>
      <Route path="/casa-chitante">
        <DashboardLayout>
          <CasaChitantePage />
        </DashboardLayout>
      </Route>
      <Route path="/automatizari-plati">
        <DashboardLayout>
          <FacturiRecurentePlatiPage />
        </DashboardLayout>
      </Route>
      <Route path="/tarife-abonamente">
        <DashboardLayout>
          <TarifeAbonamentePage />
        </DashboardLayout>
      </Route>
      <Route path="/bonuri-deconturi">
        <DashboardLayout>
          <BonuriDeconturiPage />
        </DashboardLayout>
      </Route>
      <Route path="/e-transport">
        <DashboardLayout>
          <ETransportPage />
        </DashboardLayout>
      </Route>
      <Route path="/multi-gestiune">
        <DashboardLayout>
          <MultiGestiunePage />
        </DashboardLayout>
      </Route>
      <Route path="/documente-lipsa-banca">
        <DashboardLayout>
          <DocumenteLipsaBancaPage />
        </DashboardLayout>
      </Route>
      <Route path="/radar-tva-cashflow">
        <DashboardLayout>
          <RadarTvaCashFlowPage />
        </DashboardLayout>
      </Route>
      <Route path="/risc-fiscal-parteneri">
        <DashboardLayout>
          <RiscFiscalParteneriPage />
        </DashboardLayout>
      </Route>
      <Route path="/inchidere-luna-spv">
        <DashboardLayout>
          <InchidereLunaSiWatchdogPage />
        </DashboardLayout>
      </Route>
      <Route path="/pnl-si-creante">
        <DashboardLayout>
          <PnlSiCreantePage />
        </DashboardLayout>
      </Route>
      <Route path="/lot-plati-si-inbox-extern">
        <DashboardLayout>
          <LotPlatiSiInboxExternPage />
        </DashboardLayout>
      </Route>
      {/* ── KIOSK MODULE ──────────────────────────────────────── */}
      <Route path="/kiosk/:locationId?">
        <KioskApp />
      </Route>
      {/* ────────────────────────────────────────────────────── */}
      <Route component={NotFound} />
    </Switch>
  );
}

function App() {
  return (
    <ErrorBoundary>
      <ThemeProvider defaultTheme="light" switchable>
        <TooltipProvider>
          <Toaster position="top-right" richColors />
          <Router />
          <CookieBanner />
        </TooltipProvider>
      </ThemeProvider>
    </ErrorBoundary>
  );
}

export default App;
