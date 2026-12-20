import { Switch, Route, Router as WouterRouter } from "wouter";
import { QueryClient, QueryClientProvider } from "@tanstack/react-query";
import { Toaster } from "@/components/ui/toaster";
import { TooltipProvider } from "@/components/ui/tooltip";
import { AppLayout } from "@/components/layout";
import NotFound from "@/pages/not-found";
import SetupWizard from "@/pages/setup";

import Overview from "@/pages/overview";
import Decisions from "@/pages/decisions";
import Trades from "@/pages/trades";
import Research from "@/pages/research";
import DataManager from "@/pages/data";
import Settings from "@/pages/settings";
import Help from "@/pages/help";
import Diagnostics from "@/pages/diagnostics";

const queryClient = new QueryClient({
  defaultOptions: {
    queries: {
      retry: 1,
      refetchOnWindowFocus: false,
    }
  }
});

function Router() {
  return (
    <AppLayout>
      <Switch>
        <Route path="/" component={Overview} />
        <Route path="/decisions" component={Decisions} />
        <Route path="/trades" component={Trades} />
        <Route path="/research" component={Research} />
        <Route path="/data" component={DataManager} />
        <Route path="/settings" component={Settings} />
        <Route path="/help" component={Help} />
        <Route path="/diagnostics" component={Diagnostics} />

        {/* ─── URL compat shims ─────────────────────────────────────── */}
        <Route path="/signals" component={Decisions} />
        <Route path="/v3-backend" component={Diagnostics} />

        <Route component={NotFound} />
      </Switch>
    </AppLayout>
  );
}

function App() {
  return (
    <QueryClientProvider client={queryClient}>
      <TooltipProvider>
        <WouterRouter base={import.meta.env.BASE_URL.replace(/\/$/, "")}>
          {/* Visiting the dashboard never starts setup or changes engine readiness. */}
          <Switch>
            <Route path="/setup">
              <SetupWizard onComplete={() => window.location.assign(import.meta.env.BASE_URL || "/")} />
            </Route>
            <Route component={Router} />
          </Switch>
        </WouterRouter>
        <Toaster />
      </TooltipProvider>
    </QueryClientProvider>
  );
}

export default App;
