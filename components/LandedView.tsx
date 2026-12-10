"use client";

import dynamic from "next/dynamic";

const LandedMap = dynamic(() => import("./LandedMap"), { ssr: false });

export default function LandedView() {
  return <LandedMap />;
}
