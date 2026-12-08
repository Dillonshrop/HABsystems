import "leaflet/dist/leaflet.css";
import "./globals.css";

export const metadata = { title: "HAB ops · fleet" };
export const viewport = { width: "device-width", initialScale: 1, viewportFit: "cover", themeColor: "#0e1a26" };

export default function RootLayout({ children }: { children: React.ReactNode }) {
  return (
    <html lang="en">
      <body>{children}</body>
    </html>
  );
}
